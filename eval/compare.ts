/**
 * Head-to-head on known issues (eval/cases/known.json): Bumblebee AI review vs native `ocr review`, same commits,
 * same model family (openai-codex gpt-6.1-sol for Bumblebee; OCR's chatgpt provider, configured model).
 *
 * Matching: a finding matches a known issue when it is in the same file and its range is within ±3 lines of the
 * known line. Each known issue counts at most once. Reports recall on all known issues and on confirmed ones,
 * plus findings count (a precision proxy: the unmatched findings are not necessarily wrong).
 *
 *   node eval/compare.ts [--only bumblebee|ocr] [--case <id>] [--out eval/results/compare.json]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { reviewerInput, reviewerInstructions } from "../src/agents/prompts.ts";
import { runSubagent } from "../src/agents/subagent.ts";
import { REVIEWER_CODEMODE } from "../src/agents/codemode.ts";
import { ReviewerTools } from "../src/agents/tools.ts";
import { loadConfig } from "../src/config/env.ts";
import { devCredentials } from "../src/dryrun.ts";
import { Workspace } from "../src/git/workspace.ts";
import { log } from "../src/log.ts";
import { Admission } from "../src/models/admission.ts";
import { createBumblebeeModels } from "../src/models/index.ts";
import { batchGroups, ocrPlan } from "../src/review/ocr.ts";
import { setServices } from "../src/runtime.ts";

type Known = { path: string; line: number; label: string; source: string; confirmed: boolean };
type KCase = { id: string; repo: string; from: string; to: string; paths?: string[]; known: Known[] };
type F = { path: string; startLine: number; endLine: number; title: string; body?: string; severity?: string; suggestion?: string };

const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const only = opt("--only");
const out = opt("--out") ?? "eval/results/compare.json";
let cases = JSON.parse(readFileSync("eval/cases/known.json", "utf8")) as KCase[];
if (opt("--case")) cases = cases.filter((c) => c.id === opt("--case"));

const config = loadConfig({ ...process.env, BB_DATA_DIR: join(tmpdir(), process.env.BB_CMP_TAG ?? "bb-cmp"), BB_CREDENTIALS: devCredentials() });
const models = await createBumblebeeModels(config);
const ws = new Workspace(config.paths.mirrors, config.paths.worktrees);
setServices({ config, log, models, admission: new Admission(models), workspace: ws, scanners: {} as never, github: () => ({}) as never, botLogin: "*", settings: { maxReviews: 1, paused: false, debounceMs: 0 } });

/** Check out `to` into a scratch git repo whose `main` is `from`, restricted to `paths` when given. */
function prepare(c: KCase): { dir: string; base: string } {
	const dir = join(tmpdir(), `${process.env.BB_CMP_TAG ?? "bb-cmp"}-${c.id}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const g = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 256 << 20 });
	g("init", "-q", "-b", "main");
	const exportTree = (sha: string) => {
		const files = execFileSync("git", ["-C", c.repo, "ls-tree", "-r", "--name-only", sha], { encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean);
		for (const f of files) {
			if (c.paths && !c.paths.some((p) => f === p)) continue;
			if (/(^|\/)(node_modules|dist|coverage)\//.test(f)) continue;
			const content = spawnSync("git", ["-C", c.repo, "show", `${sha}:${f}`], { maxBuffer: 64 << 20 }).stdout;
			mkdirSync(join(dir, f, ".."), { recursive: true });
			writeFileSync(join(dir, f), content);
		}
	};
	const isEmptyTree = c.from === execFileSync("git", ["-C", c.repo, "hash-object", "-t", "tree", "/dev/null"], { encoding: "utf8" }).trim();
	if (!isEmptyTree) exportTree(c.from);
	g("add", "-A");
	g("-c", "user.email=e@e", "-c", "user.name=e", "commit", "-q", "--allow-empty", "-m", "base");
	const base = g("rev-parse", "HEAD").trim();
	for (const f of g("ls-files").split("\n").filter(Boolean)) rmSync(join(dir, f), { force: true });
	exportTree(c.to);
	g("add", "-A");
	g("-c", "user.email=e@e", "-c", "user.name=e", "commit", "-q", "--allow-empty", "-m", "change");
	return { dir, base };
}

function score(c: KCase, findings: F[]): { matched: string[]; recall: number; recallConfirmed: number } {
	const hit = new Set<number>();
	c.known.forEach((k, i) => {
		if (findings.some((f) => f.path === k.path && k.line >= f.startLine - 3 && k.line <= f.endLine + 3)) hit.add(i);
	});
	const conf = c.known.map((k, i) => [k, i] as const).filter(([k]) => k.confirmed);
	return {
		matched: [...hit].map((i) => `${c.known[i]!.path}:${c.known[i]!.line}`),
		recall: hit.size / c.known.length,
		recallConfirmed: conf.length ? conf.filter(([, i]) => hit.has(i)).length / conf.length : Number.NaN,
	};
}

async function bumblebee(dir: string, base: string, id: string): Promise<{ findings: F[]; seconds: number; tokens: number; usd: number; error?: string }> {
	const t0 = Date.now();
	const fullName = `local/${basename(dir)}`;
	const mirror = ws.mirrorPath(fullName);
	rmSync(mirror, { recursive: true, force: true });
	execFileSync("git", ["clone", "-q", "--bare", "--no-local", dir, mirror]);
	const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const co = await ws.checkout(fullName, `cmp-${id}`, head, base);
	const scratch = `${co.worktree}.scratch`;
	mkdirSync(scratch, { recursive: true });
	try {
		const plan = await ocrPlan({ bin: "ocr", worktree: co.worktree, from: base, to: head, exclude: [], scratch });
		const batches = batchGroups(plan.groups, 8);
		const findings: F[] = [];
		let tokens = 0;
		let usd = 0;
		let err: string | undefined;
		const T = defineTask<null, { phase: "go" }, null>({
			name: `cmp.${id}`,
			version: 1,
			initial: () => ({ phase: "go" }),
			phases: {
				go: async (_t, rt, cx) => {
					const q = [...batches];
					const allFiles = batches.flatMap((b) => b.files);
					const main = (async () => {
						if (process.env.BB_CMP_NO_MAIN === "1" || allFiles.length === 0) return;
						const diff = execFileSync("git", ["-C", mirror, "diff", "--no-color", "-M", `${base}..${head}`, "--", ...allFiles], { encoding: "utf8", maxBuffer: 64 << 20 });
						const r = await runSubagent(rt, { key: "c-main", tier: "main", instructions: reviewerInstructions({ ruleGroup: [...new Set(batches.map((b) => b.rule))].join("\n\n---\n\n").slice(0, 30_000) }), input: reviewerInput({ title: "change", body: "", files: allFiles, diff: diff.slice(0, 400_000) }), worktree: co.worktree, allowedPaths: new Set(allFiles), maxTurns: 60 }, cx);
						console.error(`[main] status=${r.status} ${r.status === "done" ? `findings=${r.findings.length} tokens=${r.usage.tokens} model=${r.model.modelId}` : r.detail}`);
						if (r.status !== "done") {
							err ??= `main: ${r.detail}`;
							return;
						}
						tokens += r.usage.tokens;
						usd += r.usage.usd;
						findings.push(...r.findings.map((f) => ({ ...f, title: `[opus] ${f.title}` })));
					})();
					await Promise.all([main, ...
						Array.from({ length: process.env.BB_CMP_NO_BATCH === "1" ? 0 : 4 }, async () => {
							for (let b = q.shift(); b; b = q.shift()) {
								const diff = execFileSync("git", ["-C", mirror, "diff", "--no-color", "-M", `${base}..${head}`, "--", ...b.files], { encoding: "utf8", maxBuffer: 64 << 20 });
								const r = await runSubagent(rt, { key: `c-${b.id}`, tier: "batch", instructions: reviewerInstructions({ ruleGroup: b.rule }), input: reviewerInput({ title: "change", body: "", files: b.files, diff: diff.slice(0, 200_000) }), worktree: co.worktree, allowedPaths: new Set(b.files) }, cx);
								if (r.status !== "done") {
									err ??= r.detail;
									continue;
								}
								tokens += r.usage.tokens;
								usd += r.usage.usd;
								findings.push(...r.findings.map((f) => ({ ...f, title: `[sol] ${f.title}` })));
							}
						}),
					]);
					await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), cx);
				},
			},
			abort: (_t, rt, cx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), cx),
		});
		const reg = createRegistry();
		reg.install(defineExtension({ name: "cmp", tasks: [T] }));
		reg.install(ReviewerTools);
		reg.install(REVIEWER_CODEMODE);
		const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, ctx);
		const root = await h.root(ctx);
		const tid = await root.commit((tx: Tx) => tx.createTask(T, null, { ownership: { kind: "conversation" } }), ctx);
		h.resume();
		await h.waitForTask(tid, ctx);
		await h.close(ctx);
		return { findings, seconds: Math.round((Date.now() - t0) / 1000), tokens, usd, ...(err ? { error: err } : {}) };
	} finally {
		await ws.remove(co).catch(() => undefined);
		rmSync(scratch, { recursive: true, force: true });
	}
}

function nativeOcr(dir: string, base: string): { findings: F[]; seconds: number; tokens: number; error?: string } {
	const t0 = Date.now();
	const r = spawnSync("ocr", ["review", "--from", base, "--to", "HEAD", "--format", "json", "--audience", "agent", "--concurrency", "4"], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20, timeout: 1_800_000 });
	const seconds = Math.round((Date.now() - t0) / 1000);
	try {
		const d = JSON.parse(r.stdout) as { comments?: { path: string; start_line: number; end_line?: number; content: string }[]; summary?: { total_tokens?: number }; status?: string };
		return { findings: (d.comments ?? []).map((c) => ({ path: c.path, startLine: c.start_line, endLine: c.end_line ?? c.start_line, title: c.content.slice(0, 120), body: c.content, ...((c as { severity?: string }).severity ? { severity: (c as { severity?: string }).severity } : {}) })), seconds, tokens: d.summary?.total_tokens ?? 0, ...(d.status !== "complete" ? { error: `ocr status ${d.status}` } : {}) };
	} catch {
		return { findings: [], seconds, tokens: 0, error: `ocr failed (exit ${r.status}): ${(r.stderr || "").slice(-300)}` };
	}
}

const results: Record<string, unknown>[] = [];
for (const c of cases) {
	const { dir, base } = prepare(c);
	const row: Record<string, unknown> = { id: c.id, known: c.known.length, confirmed: c.known.filter((k) => k.confirmed).length };
	const runs = await Promise.all([
		only === "ocr" ? undefined : bumblebee(dir, base, c.id),
		only === "bumblebee" ? undefined : Promise.resolve(nativeOcr(dir, base)),
	]);
	for (const [name, r] of [["bumblebee", runs[0]], ["ocr", runs[1]]] as const) {
		if (!r) continue;
		const s = score(c, r.findings);
		row[name] = { ...s, findings: r.findings.length, seconds: r.seconds, tokens: r.tokens, ...("usd" in r ? { usd: +(r.usd as number).toFixed(3) } : {}), ...(r.error ? { error: r.error.slice(0, 200) } : {}), all: r.findings.map((f) => `${f.path}:${f.startLine} ${f.title.slice(0, 90)}`), full: r.findings };
		console.log(`${c.id.padEnd(26)} ${name.padEnd(9)} recall ${(s.recall * 100).toFixed(0).padStart(3)}% (${s.matched.length}/${c.known.length}) confirmed ${Number.isNaN(s.recallConfirmed) ? "  -" : `${(s.recallConfirmed * 100).toFixed(0).padStart(3)}%`} findings ${r.findings.length} ${r.seconds}s${r.error ? ` ERR ${r.error.slice(0, 80)}` : ""}`);
	}
	results.push(row);
	rmSync(dir, { recursive: true, force: true });
}
const agg = (name: string) => {
	const rs = results.map((r) => ({ r: r[name] as { matched: string[]; findings: number; seconds: number; recallConfirmed: number } | undefined, c: r })).filter((x) => x.r);
	const known = rs.reduce((s, x) => s + (x.c.known as number), 0);
	const matched = rs.reduce((s, x) => s + x.r!.matched.length, 0);
	const confKnown = rs.reduce((s, x) => s + (x.c.confirmed as number), 0);
	const confMatched = rs.reduce((s, x) => s + (Number.isNaN(x.r!.recallConfirmed) ? 0 : Math.round(x.r!.recallConfirmed * (x.c.confirmed as number))), 0);
	return { cases: rs.length, recall: +(matched / known).toFixed(3), matched, known, recallConfirmed: confKnown ? +(confMatched / confKnown).toFixed(3) : null, confirmedMatched: confMatched, confirmedKnown: confKnown, findings: rs.reduce((s, x) => s + x.r!.findings, 0), secondsTotal: rs.reduce((s, x) => s + x.r!.seconds, 0) };
};
const summary = { at: new Date().toISOString(), bumblebee: agg("bumblebee"), ocr: agg("ocr") };
mkdirSync("eval/results", { recursive: true });
writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
console.log(`\n${JSON.stringify(summary, null, 2)}\n→ ${out}`);
