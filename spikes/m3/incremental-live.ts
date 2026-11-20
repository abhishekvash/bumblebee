/**
 * M3 live test on abhishekvash/bumblebee-sandbox (user token; Check Runs stubbed):
 *   1. fresh PR #3 adds a SQL concat (opengrep, blocking) + a harmless file → review 1 posts a comment
 *   2. push: fix the SQL concat (parameterized) + touch the harmless file → review 2 (incremental)
 *      - opengrep finding gone from a completed scanner → ledger "fixed", thread replied "✅ Fixed" + resolved
 *      - gate success, summary edited in place (still one sticky comment)
 *      - AI delta scope: only the file changed since review 1 is in deltaPaths
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { loadConfig } from "../../src/config/env.ts";
import { devCredentials } from "../../src/dryrun.ts";
import { LedgerDoc, PrStateDoc } from "../../src/durable/docs.ts";
import { route } from "../../src/durable/router.ts";
import { Workspace } from "../../src/git/workspace.ts";
import { type GitHubPort, tokenPort } from "../../src/github/client.ts";
import { log } from "../../src/log.ts";
import { Admission } from "../../src/models/admission.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness, ROOT, scannerSettings } from "../../src/server.ts";

const OWNER = "abhishekvash";
const REPO = "bumblebee-sandbox";
const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const me = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
const sh = (cwd: string, ...a: string[]) => execFileSync(a[0]!, a.slice(1), { cwd, encoding: "utf8" });

// ── set up a fresh PR ───────────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), "bb-m3-"));
sh(work, "gh", "repo", "clone", `${OWNER}/${REPO}`, ".", "--", "-q");
const branch = `m3-${Date.now()}`;
sh(work, "git", "checkout", "-q", "-b", branch);
writeFileSync(
	join(work, "src/users.ts"),
	`export function findUser(db: { query(q: string): unknown }, name: string) {\n  return db.query("SELECT * FROM users WHERE name = '" + name + "'");\n}\n`,
);
writeFileSync(join(work, "src/notes.ts"), "export const NOTE = 'v1';\n");
sh(work, "git", "add", "-A");
sh(work, "git", "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "m3: add user lookup");
sh(work, "git", "push", "-q", "-u", "origin", branch);
const prUrl = sh(
	work,
	"gh",
	"pr",
	"create",
	"-R",
	`${OWNER}/${REPO}`,
	"--base",
	"main",
	"--head",
	branch,
	"--title",
	"M3 incremental test",
	"--body",
	"auto",
)
	.trim()
	.split("\n")
	.pop()!;
const number = Number(prUrl.split("/").pop());
const PR = `${OWNER}/${REPO}#${number}`;
console.log("PR", prUrl);

// ── services (real GitHub except Check Runs) ─────────────────────────────
const real = tokenPort(token);
const port = new Proxy(real, {
	get(t, p, r) {
		if (p === "createCheckRun") return async () => ({ id: 1 });
		if (p === "updateCheckRun")
			return async (_o: string, _r: string, _i: number, a: { conclusion?: string }) =>
				void (lastConclusion = a.conclusion);
		if (p === "findCheckRun") return async () => undefined;
		const v = Reflect.get(t, p, r);
		return typeof v === "function" ? v.bind(t) : v;
	},
}) as GitHubPort;
let lastConclusion: string | undefined;
const config = loadConfig({
	...process.env,
	BB_DATA_DIR: mkdtempSync(join(tmpdir(), "bb-m3data-")),
	BB_CREDENTIALS: devCredentials(),
});
const models = await createBumblebeeModels(config);
const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
setServices({
	config,
	log,
	models,
	admission: new Admission(models),
	workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
	scanners: scannerSettings(config, join(ROOT, ".tools")),
	github: () => port,
	botLogin: me,
	settings,
});
const h = await openHarness(new MemoryStorage(), models);
h.resume();

async function review(delivery: string, action: "opened" | "push"): Promise<void> {
	const p = await real.pull(OWNER, REPO, number);
	await route(
		h,
		delivery,
		{
			type: "pr",
			action,
			snap: {
				installationId: 0,
				pr: PR,
				owner: OWNER,
				repo: REPO,
				number,
				headSha: p.headSha,
				baseSha: p.baseSha,
				baseRef: p.baseRef,
				author: p.author,
				authorIsBot: true /* scanners only: deterministic test */,
				draft: false,
				title: p.title,
				body: p.body,
			},
		},
		settings,
		ctx,
	);
	const id = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
	if (id) await h.waitForTask(id as never, ctx);
}
const results: [string, boolean, string][] = [];
const check = (n: string, ok: boolean, d = "") => (
	results.push([n, ok, d]), console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? ` - ${d}` : ""}`)
);

try {
	await review("m3-1", "opened");
	const l1 = Object.values((await h.snapshot(LedgerDoc, PR, ctx))!.entries);
	const sql = l1.find((e) => e.rule.includes("sql-string-concat"));
	check(
		"review 1: SQL finding posted and blocking",
		!!sql?.commentId && sql.blocking && lastConclusion === "failure",
		JSON.stringify({ comment: sql?.commentId, thread: sql?.threadId, conclusion: lastConclusion }),
	);

	// push 2: fix SQL (parameterized) and touch notes.ts
	writeFileSync(
		join(work, "src/users.ts"),
		`export function findUser(db: { query(q: string, p: unknown[]): unknown }, name: string) {\n  return db.query("SELECT * FROM users WHERE name = $1", [name]);\n}\n`,
	);
	writeFileSync(join(work, "src/notes.ts"), "export const NOTE = 'v2';\n");
	sh(work, "git", "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qam", "m3: parameterize query");
	sh(work, "git", "push", "-q");
	const localHead = sh(work, "git", "rev-parse", "HEAD").trim();
	for (let i = 0; i < 30 && (await real.pull(OWNER, REPO, number)).headSha !== localHead; i++)
		await new Promise((r) => setTimeout(r, 1000));
	console.log(
		"head after push",
		localHead.slice(0, 7),
		"api:",
		(await real.pull(OWNER, REPO, number)).headSha.slice(0, 7),
	);
	await review("m3-2", "push");
	const st2 = await h.snapshot(PrStateDoc, PR, ctx);
	console.log(
		"state after review 2",
		JSON.stringify({
			gen: st2?.generation,
			head: st2?.headSha?.slice(0, 7),
			last: st2?.lastReviewedSha?.slice(0, 7),
			active: st2?.active,
			pending: st2?.pending,
		}),
	);
	const l2 = (await h.snapshot(LedgerDoc, PR, ctx))!.entries;
	const sql2 = sql ? l2[sql.fp] : undefined;
	check("review 2: SQL finding marked fixed", sql2?.status === "fixed", JSON.stringify(sql2?.status));
	check("review 2: gate success", lastConclusion === "success", String(lastConclusion));
	const threads = await real.reviewThreads(OWNER, REPO, number);
	const t = threads.find((x) => x.id === sql2?.threadId);
	check(
		"thread replied ✅ Fixed and resolved",
		!!t?.isResolved && t.replies.some((r) => r.body.includes("✅ Fixed")),
		JSON.stringify({ resolved: t?.isResolved, replies: t?.replies.length }),
	);
	const summaries = (await real.listIssueComments(OWNER, REPO, number)).filter((c) => c.body.includes("bb:summary"));
	check(
		"one sticky summary, shows 'Fixed since last review'",
		summaries.length === 1 && summaries[0]!.body.includes("Fixed since last review"),
		`count=${summaries.length}`,
	);
	const st = await h.snapshot(PrStateDoc, PR, ctx);
	check("lastReviewedSha advanced to head 2", st?.lastReviewedSha === (await real.pull(OWNER, REPO, number)).headSha);
} finally {
	await h.close(ctx);
	sh(work, "gh", "pr", "close", String(number), "-R", `${OWNER}/${REPO}`, "--delete-branch");
	rmSync(work, { recursive: true, force: true });
}
console.log(`\n${results.filter((r) => r[1]).length}/${results.length} passed`);
