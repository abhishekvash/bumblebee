/**
 * Golden-set evaluation. For each mined case (bug-introducing commit + known buggy lines):
 *   - check out `intro` in a worktree of a local mirror (no GitHub needed),
 *   - run the same AI review the server runs (OCR delegate plan → reviewer subagents) with `intro^..intro` as the PR,
 *   - score: HIT if any finding's range overlaps a known buggy line (±2) in the same file.
 * Reports recall, findings/case, tokens, list-price $, latency. Precision proxy: share of findings that land on
 * buggy lines (the rest are not necessarily false: real reviewers find other things; sample them by hand).
 *
 *   node eval/run.ts [--cases eval/cases/*.json] [--limit N] [--tier deep|fast] [--providers openai-codex] [--out eval/results/x.json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { reviewerInput, reviewerInstructions } from "../src/agents/prompts.ts";
import { runSubagent } from "../src/agents/subagent.ts";
import { REVIEWER_CODEMODE } from "../src/agents/codemode.ts";
import { ReviewerTools } from "../src/agents/tools.ts";
import { leadTurn } from "../src/agents/lead.ts";
import { loadConfig } from "../src/config/env.ts";
import { Workspace } from "../src/git/workspace.ts";
import { log } from "../src/log.ts";
import { Admission } from "../src/models/admission.ts";
import { createBumblebeeModels } from "../src/models/index.ts";
import { batchGroups, ocrPlan } from "../src/review/ocr.ts";
import { setServices } from "../src/runtime.ts";

type Case = { id: string; repo: string; introSha: string; fixSha: string; fixSubject: string; buggy: { path: string; lines: number[] }[]; introFiles: number; introLines: number };

const args = process.argv.slice(2);
const opt = (k: string, d?: string) => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : d;
};
const caseFiles = args.filter((a, i) => a.endsWith(".json") && args[i - 1] !== "--out");
const cases: Case[] = (caseFiles.length ? caseFiles : ["eval/cases/profound-rep-monorepo.json", "eval/cases/profound-backend.json", "eval/cases/profound-ai-agent.json"]).flatMap((f) => JSON.parse(readFileSync(f, "utf8")) as Case[]);
const limit = Number(opt("--limit", String(cases.length)));
const tier = (opt("--tier", "batch") as import("../src/models/index.ts").Role) ?? "batch";
const useLead = args.includes("--lead");
const out = opt("--out", `eval/results/run-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.json`)!;
if (opt("--providers")) process.env.BB_DISABLE_PROVIDERS = ["openai-codex", "claude-code", "openai", "anthropic"].filter((p) => !opt("--providers")!.split(",").includes(p)).join(",");

const dataDir = join(tmpdir(), "bb-eval");
const { devCredentials } = await import("../src/dryrun.ts");
const config = loadConfig({ ...process.env, BB_DATA_DIR: dataDir, BB_CREDENTIALS: devCredentials() });
const models = await createBumblebeeModels(config);
const workspace = new Workspace(config.paths.mirrors, config.paths.worktrees);
setServices({ config, log, models, admission: new Admission(models), workspace, scanners: {} as never, github: () => ({}) as never, botLogin: "*", settings: { maxReviews: 1, paused: false, debounceMs: 0 } });

type CaseResult = {
	id: string;
	hit: boolean;
	findings: number;
	onBuggy: number;
	tokens: number;
	usd: number;
	seconds: number;
	models: string[];
	leadFindings?: number;
	error?: string;
	sample?: { path: string; startLine: number; title: string; onBuggy: boolean }[];
};

function overlaps(c: Case, f: { path: string; startLine: number; endLine: number }): boolean {
	const b = c.buggy.find((x) => x.path === f.path);
	return !!b && b.lines.some((l) => l >= f.startLine - 2 && l <= f.endLine + 2);
}

async function reviewCase(c: Case): Promise<CaseResult> {
	const t0 = Date.now();
	const fullName = `local/${basename(c.repo)}`;
	const mirror = workspace.mirrorPath(fullName);
	if (!existsSync(join(mirror, "HEAD"))) {
		mkdirSync(mirror, { recursive: true });
		execFileSync("git", ["clone", "-q", "--bare", "--no-tags", c.repo, mirror]);
	}
	const co = await workspace.checkout(fullName, `eval-${c.introSha.slice(0, 10)}`, c.introSha, `${c.introSha}^`);
	const scratch = join(co.worktree, "..", `${basename(co.worktree)}.scratch`);
	mkdirSync(scratch, { recursive: true });
	try {
		const plan = await ocrPlan({ bin: "ocr", worktree: co.worktree, from: `${c.introSha}^`, to: c.introSha, exclude: [], scratch });
		const batches = batchGroups(plan.groups, 8);
		const subject = execFileSync("git", ["-C", mirror, "log", "-1", "--format=%s%n%n%b", c.introSha], { encoding: "utf8" });
		const findings: { path: string; startLine: number; endLine: number; title: string }[] = [];
		let tokens = 0;
		let usd = 0;
		const usedModels = new Set<string>();
		let firstErr: string | undefined;
		let leadFindings = 0;
		const T = defineTask<null, { phase: "go" }, null>({
			name: `eval.${c.id}`,
			version: 1,
			initial: () => ({ phase: "go" }),
			phases: {
				go: async (_t, rt, cx) => {
					await Promise.all(
						batches.map(async (b) => {
							const diff = execFileSync("git", ["-C", mirror, "diff", "--no-color", "-M", `${c.introSha}^..${c.introSha}`, "--", ...b.files], { encoding: "utf8", maxBuffer: 64 << 20 });
							const r = await runSubagent(rt, { key: `e-${b.id}`, tier, instructions: reviewerInstructions({ ruleGroup: b.rule }), input: reviewerInput({ title: subject.split("\n")[0]!, body: subject, files: b.files, diff: diff.slice(0, 200_000) }), worktree: co.worktree, allowedPaths: new Set(b.files) }, cx);
							if (r.status !== "done") {
								firstErr ??= r.detail;
								return;
							}
							tokens += r.usage.tokens;
							usd += r.usage.usd;
							usedModels.add(`${r.model.provider}/${r.model.modelId}`);
							findings.push(...r.findings);
						}),
					);
					if (useLead) {
						const pick = await (await import("../src/runtime.ts")).services().admission.pick(tier);
						if (!("unavailable" in pick)) {
							const stat = execFileSync("git", ["-C", mirror, "diff", "--stat", "--no-color", `${c.introSha}^..${c.introSha}`], { encoding: "utf8" });
							const allFiles = new Set(batches.flatMap((b) => b.files));
							const lr = await leadTurn(rt, { meta: undefined, model: pick.model, worktree: co.worktree, allowedPaths: allFiles, headAncestor: true, headSha: c.introSha, baseSha: `${c.introSha}^`, epoch: 1, ledger: {}, batchFindings: findings as never, diffSummary: stat, title: subject.split("\n")[0]!, body: subject }, cx);
							if ("error" in lr) firstErr ??= lr.error;
							else {
								findings.push(...lr.findings);
								tokens += lr.tokens;
								usd += lr.usd;
								leadFindings += lr.findings.length;
							}
						}
					}
					await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), cx);
				},
			},
			abort: (_t, rt, cx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), cx),
		});
		const reg = createRegistry();
		reg.install(defineExtension({ name: "eval", tasks: [T] }));
		reg.install(ReviewerTools);
		reg.install(REVIEWER_CODEMODE);
		const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, ctx);
		const root = await h.root(ctx);
		const id = await root.commit((tx: Tx) => tx.createTask(T, null, { ownership: { kind: "conversation" } }), ctx);
		h.resume();
		await h.waitForTask(id, ctx);
		await h.close(ctx);
		const onBuggy = findings.filter((f) => overlaps(c, f)).length;
		return {
			id: c.id,
			hit: onBuggy > 0,
			findings: findings.length,
			onBuggy,
			tokens,
			usd,
			seconds: Math.round((Date.now() - t0) / 1000),
			models: [...usedModels],
			leadFindings,
			...(firstErr && findings.length === 0 && batches.length > 0 ? { error: firstErr } : {}),
			...(batches.length === 0 ? { error: "OCR selected no reviewable files" } : {}),
			sample: findings.slice(0, 8).map((f) => ({ path: f.path, startLine: f.startLine, title: f.title, onBuggy: overlaps(c, f) })),
		};
	} catch (e) {
		return { id: c.id, hit: false, findings: 0, onBuggy: 0, tokens: 0, usd: 0, seconds: Math.round((Date.now() - t0) / 1000), models: [], error: (e as Error).message.slice(0, 300) };
	} finally {
		await workspace.remove(co).catch(() => undefined);
		rmSync(scratch, { recursive: true, force: true });
	}
}

const results: CaseResult[] = [];
const CONCURRENCY = 2;
const queue = cases.slice(0, limit);
await Promise.all(
	Array.from({ length: CONCURRENCY }, async () => {
		for (let c = queue.shift(); c; c = queue.shift()) {
			const r = await reviewCase(c);
			results.push(r);
			console.log(`${r.hit ? "HIT " : r.error ? "ERR " : "miss"} ${r.id.padEnd(36)} findings=${r.findings} onBuggy=${r.onBuggy} ${r.seconds}s $${r.usd.toFixed(3)}${r.error ? ` ${r.error.slice(0, 120)}` : ""}`);
		}
	}),
);
const scored = results.filter((r) => !r.error);
const sum = (k: keyof CaseResult) => scored.reduce((s, r) => s + Number(r[k]), 0);
const summary = {
	at: new Date().toISOString(),
	tier,
	cases: results.length,
	scored: scored.length,
	errors: results.length - scored.length,
	recall: scored.length ? +(scored.filter((r) => r.hit).length / scored.length).toFixed(3) : 0,
	findingsPerCase: scored.length ? +(sum("findings") / scored.length).toFixed(2) : 0,
	onBuggyShare: sum("findings") ? +(sum("onBuggy") / sum("findings")).toFixed(3) : 0,
	tokensPerCase: scored.length ? Math.round(sum("tokens") / scored.length) : 0,
	usdPerCase: scored.length ? +(sum("usd") / scored.length).toFixed(4) : 0,
	secondsP50: scored.map((r) => r.seconds).sort((a, b) => a - b)[Math.floor(scored.length / 2)] ?? 0,
	models: [...new Set(scored.flatMap((r) => r.models))],
};
mkdirSync("eval/results", { recursive: true });
writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
console.log(`\n${JSON.stringify(summary, null, 2)}\n→ ${out}`);
