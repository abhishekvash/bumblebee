/**
 * Build "known issues" cases from reviews that already happened on the user's repos:
 *   - cat.log: CodeRabbit/Macroscope inline findings on PRs #2–#4, each scored at the commit it was made on
 *   - bare-minimum-theory: CodeRabbit findings on PR #38 (commit 5cab613), Macroscope on PR #39, and OCR's own
 *     range sessions (fix/ocr-findings, chore/upgrade-sveltekit-3), the latter fixed in 0d86b4f with tests
 *   - moada-admin: the independent security review's 5 confirmed findings at baseline 9dd8c39 (one large commit;
 *     the case is restricted to the files those findings live in, so the review is a realistic PR size)
 *
 * A case = (repo, from, to, restrictPaths?) + known issues [{path, line, label, source, confirmed}].
 * "confirmed" = the author fixed it (reply "Fixed in …", a fix commit with a regression test, or the security review).
 *
 *   node eval/build-known.ts > eval/cases/known.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const HOME = process.env.HOME!;
const git = (repo: string, ...a: string[]) => execFileSync("git", ["-C", repo, "--no-pager", ...a], { encoding: "utf8", maxBuffer: 64 << 20 }).trim();
type Known = { path: string; line: number; label: string; source: string; confirmed: boolean };
type KCase = { id: string; repo: string; from: string; to: string; paths?: string[]; known: Known[] };
const cases: KCase[] = [];

// ── PR review-bot comments (cat.log, bmt) ─────────────────────────────────
function fromPrComments(repoName: string, prs: number[], idPrefix: string): void {
	const repo = `${HOME}/Projects/Personal/${repoName}`;
	git(repo, "fetch", "-q", "origin", "+refs/pull/*/head:refs/pr/*", "+refs/heads/main:refs/remotes/origin/main");
	for (const n of prs) {
		const raw = execFileSync("gh", ["api", `repos/abhishekvash/${repoName}/pulls/${n}/comments`, "--paginate"], { encoding: "utf8", maxBuffer: 64 << 20 });
		const cs = JSON.parse(raw) as { id: number; in_reply_to_id?: number; user: { login: string }; path: string; line?: number; original_line?: number; original_commit_id: string; body: string }[];
		const replies = new Map<number, string[]>();
		for (const c of cs) if (c.in_reply_to_id) replies.set(c.in_reply_to_id, [...(replies.get(c.in_reply_to_id) ?? []), c.body]);
		const byCommit = new Map<string, Known[]>();
		for (const c of cs) {
			if (c.in_reply_to_id || !c.user.login.endsWith("[bot]")) continue;
			if (/(^|\/)tests?\/|\.test\.|\.spec\./.test(c.path)) continue; // test-file nits are out of scope
			const line = c.original_line ?? c.line;
			if (!line) continue;
			const body = c.body.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
			const human = replies.get(c.id) ?? [];
			const confirmed = human.some((h) => /^\s*fixed\b/i.test(h));
			const k: Known = { path: c.path, line, label: body.slice(0, 160), source: c.user.login.replace("[bot]", ""), confirmed };
			byCommit.set(c.original_commit_id, [...(byCommit.get(c.original_commit_id) ?? []), k]);
		}
		for (const [commit, known] of byCommit) {
			const base = git(repo, "merge-base", commit, "origin/main");
			cases.push({ id: `${idPrefix}-pr${n}-${commit.slice(0, 7)}`, repo, from: base, to: commit, known });
		}
	}
}

fromPrComments("cat.log", [2, 3, 4], "catlog");
fromPrComments("bare-minimum-theory", [38, 39], "bmt");

// ── bmt: OCR's own range sessions (fixed afterwards with regression tests) ──
{
	const repo = `${HOME}/Projects/Personal/bare-minimum-theory`;
	const dir = `${HOME}/.opencodereview/sessions/Users-abhishekvash-Projects-Personal-bare-minimum-theory`;
	for (const [sid, label] of [["9be53613-9e0a-420a-a4dd-0e8f37407851", "upgrade"], ["b8e54679-fe16-424e-a12a-8350428a772a", "fixocr"]] as const) {
		const head = JSON.parse(readFileSync(`${dir}/${sid}.jsonl`, "utf8").split("\n")[0]!) as { diffFrom: string; diffTo: string };
		const to = git(repo, "rev-parse", head.diffTo.includes("upgrade") ? "0d86b4f^" : "refs/pr/38~2"); // commit OCR reviewed (before its fixes)
		const from = git(repo, "merge-base", to, "origin/main");
		const comments = JSON.parse(execFileSync("ocr", ["session", "comments", sid, "--json"], { cwd: repo, encoding: "utf8" })) as { path: string; start_line: number; content: string }[];
		cases.push({ id: `bmt-ocr-${label}`, repo, from, to, known: comments.map((c) => ({ path: c.path, line: c.start_line, label: c.content.slice(0, 160), source: "ocr-native", confirmed: label === "upgrade" })) });
	}
}

// ── moada-admin: independent security review, baseline 9dd8c39 ─────────────
{
	const repo = `${HOME}/Projects/Personal/moada-admin`;
	const base = "9dd8c39928702b87184e2d0f949680e04dd004e7";
	const empty = git(repo, "hash-object", "-t", "tree", "/dev/null");
	const known: Known[] = [
		{ path: "packages/policy/store.ts", line: 50, label: "R1 clock rollback revives expiry during dispatch (now() expires all open actions; unconditional dispatch update)", source: "security-review", confirmed: true },
		{ path: "packages/policy/store.ts", line: 200, label: "R1 dispatch transition not conditional on state after now()", source: "security-review", confirmed: true },
		{ path: "packages/google/catalogue.ts", line: 31, label: "R2 leading whitespace bypasses @-file indirection check", source: "security-review", confirmed: true },
		{ path: "packages/google/runner.ts", line: 23, label: "R3 provider retries can repeat a mutation after an uncertain outcome", source: "security-review", confirmed: true },
		{ path: "packages/relay/upstream/src/relay_ws.rs", line: 409, label: "R4 raw untrusted parser error logged", source: "security-review", confirmed: true },
		{ path: "packages/relay/upstream/src/metrics.rs", line: 146, label: "R4 untrusted op string as unbounded metrics key", source: "security-review", confirmed: true },
		{ path: "apps/admin/src/ui/dashboard.tsx", line: 27, label: "R5 approvals screen exposes no attachment metadata/review", source: "security-review", confirmed: true },
	];
	// the baseline is one 115-file commit; review only the files with findings plus their siblings (a PR-sized slice)
	const paths = ["packages/policy/store.ts", "packages/google/catalogue.ts", "packages/google/runner.ts", "packages/relay/upstream/src/relay_ws.rs", "packages/relay/upstream/src/metrics.rs", "apps/admin/src/ui/dashboard.tsx"];
	cases.push({ id: "moada-9dd8c39-security", repo, from: empty, to: base, paths, known });
}

process.stdout.write(`${JSON.stringify(cases, null, 2)}\n`);
console.error(cases.map((c) => `${c.id}: ${c.known.length} known (${c.known.filter((k) => k.confirmed).length} confirmed)`).join("\n"));
