/**
 * Funnel eval on known issues (eval/cases/known.json):
 *   stage 1: native OCR review (Astra 6.2 medium by default) + advisory/security scanners (when BB_TOOLS_DIR is set)
 *            + design review (Astra, when --design);
 *   stage 2: Opus denoiser (code mode).
 * Scores recall before and after stage 2 and counts known issues the denoiser dropped. It also records how Opus used
 * code mode: model turns, codemode scripts, nested read calls, calls per script.
 *
 *   node eval/funnel.ts [--case <id>] [--design] [--out eval/results/funnel.json]
 *   BB_FUNNEL_OCR_FROM=eval/results/compare-known.json  reuse saved stage-1 OCR comments instead of running OCR
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { REVIEWER_CODEMODE } from "../src/agents/codemode.ts";
import { applyDenoise, DenoiseTools, type DenoiseOutcome, denoise } from "../src/agents/denoise.ts";
import { ReviewerTools } from "../src/agents/tools.ts";
import { DesignTools, runDesignCheck } from "../src/checks/design/task.ts";
import { loadConfig } from "../src/config/env.ts";
import { loadBaseConfig } from "../src/config/repo-config.ts";
import { devCredentials } from "../src/dryrun.ts";
import { prDiff, Workspace } from "../src/git/workspace.ts";
import { AnchorMap } from "../src/github/diff.ts";
import { log } from "../src/log.ts";
import { Admission } from "../src/models/admission.ts";
import { createBumblebeeModels, ROLES } from "../src/models/index.ts";
import type { Finding } from "../src/review/finding.ts";
import { type OcrReviewOutcome, ocrReview } from "../src/review/ocr-review.ts";
import type { Prepared } from "../src/review/pipeline.ts";
import { ROOT, setServices } from "../src/runtime.ts";
import { ADVISORY_SCANNERS } from "../src/scanners/advisory.ts";
import { runScanners, scannersFor } from "../src/scanners/registry.ts";

type Known = { path: string; line: number; label: string; source: string; confirmed: boolean };
type KCase = { id: string; repo: string; from: string; to: string; paths?: string[]; known: Known[] };

const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const out = opt("--out") ?? "eval/results/funnel.json";
const withDesign = args.includes("--design");
let cases = JSON.parse(readFileSync("eval/cases/known.json", "utf8")) as KCase[];
if (opt("--case")) {
	const ids = new Set(opt("--case")!.split(","));
	cases = cases.filter((c) => ids.has(c.id));
}
const TAG = process.env.BB_CMP_TAG ?? "bb-fun";
const saved = process.env.BB_FUNNEL_OCR_FROM
	? (JSON.parse(readFileSync(process.env.BB_FUNNEL_OCR_FROM, "utf8")) as { results: { id: string; ocr?: { full?: { path: string; startLine: number; endLine: number; body?: string; title: string; severity?: string }[] } }[] })
	: undefined;

const config = loadConfig({ ...process.env, BB_DATA_DIR: join(tmpdir(), TAG), BB_CREDENTIALS: devCredentials() });
const models = await createBumblebeeModels(config);
const ws = new Workspace(config.paths.mirrors, config.paths.worktrees);
const toolsDir = process.env.BB_TOOLS_DIR;
setServices({
	config,
	log,
	models,
	admission: new Admission(models),
	workspace: ws,
	scanners: {
		...(toolsDir ? { toolsDir } : {}),
		osvDbDir: join(config.BB_DATA_DIR, "osv-db"),
		osvMaxDbAgeMs: 30 * 24 * 3600_000,
		opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
		extra: ADVISORY_SCANNERS,
	},
	github: () => ({}) as never,
	botLogin: "*",
	settings: { maxReviews: 1, paused: false, debounceMs: 0 },
});


function prepareRepo(c: KCase): { dir: string; base: string } {
	const dir = join(tmpdir(), `${TAG}-${c.id}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const g = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 256 << 20 });
	g("init", "-q", "-b", "main");
	const exportTree = (sha: string) => {
		const files = execFileSync("git", ["-C", c.repo, "ls-tree", "-r", "--name-only", sha], { encoding: "utf8", maxBuffer: 64 << 20 })
			.split("\n")
			.filter(Boolean);
		for (const f of files) {
			if (c.paths && !c.paths.some((p) => f === p)) continue;
			if (/(^|\/)(node_modules|dist|coverage)\//.test(f)) continue;
			const content = spawnSync("git", ["-C", c.repo, "show", `${sha}:${f}`], { maxBuffer: 64 << 20 }).stdout;
			mkdirSync(join(dir, f, ".."), { recursive: true });
			writeFileSync(join(dir, f), content);
		}
	};
	const empty = execFileSync("git", ["-C", c.repo, "hash-object", "-t", "tree", "/dev/null"], { encoding: "utf8" }).trim();
	if (c.from !== empty) exportTree(c.from);
	g("add", "-A");
	g("-c", "user.email=e@e", "-c", "user.name=e", "commit", "-q", "--allow-empty", "-m", "base");
	const base = g("rev-parse", "HEAD").trim();
	for (const f of g("ls-files").split("\n").filter(Boolean)) rmSync(join(dir, f), { force: true });
	exportTree(c.to);
	g("add", "-A");
	g("-c", "user.email=e@e", "-c", "user.name=e", "commit", "-q", "--allow-empty", "-m", "change");
	return { dir, base };
}

const near = (k: Known, f: { path: string; startLine: number; endLine: number }) =>
	f.path === k.path && k.line >= f.startLine - 3 && k.line <= f.endLine + 3;
function score(c: KCase, fs: readonly { path: string; startLine: number; endLine: number }[]) {
	const hit = c.known.map((k) => fs.some((f) => near(k, f)));
	return {
		matched: hit.filter(Boolean).length,
		confirmed: c.known.filter((k, i) => k.confirmed && hit[i]).length,
		hit,
	};
}

/** How the denoiser used code mode, read from its transcript. */
async function transcriptStats(h: Harness, conversationId: number) {
	const conv = await h.conversation(conversationId as never, ctx);
	let turns = 0;
	let scripts = 0;
	let direct = 0;
	const perScript: number[] = [];
	let cursor: unknown;
	do {
		// biome-ignore lint/suspicious/noExplicitAny: transcript shape
		const page: any = await conv!.entries({ order: "ascending" }, 200, cursor as never, ctx);
		for (const e of page.items) {
			for (const m of e.model ?? []) {
				if (m.role === "assistant") {
					turns++;
					for (const c of m.content ?? []) {
						if (c.type !== "toolCall") continue;
						if (c.name === "codemode") {
							scripts++;
							const code = String(c.arguments?.code ?? "");
							perScript.push((code.match(/tools\.(read_file|grep|list_files)\s*\(/g) ?? []).length);
						} else if (c.name !== "submit_verdicts") direct++;
					}
				}
			}
		}
		cursor = page.next;
	} while (cursor);
	return { turns, scripts, directReadCalls: direct, readCallSitesPerScript: perScript };
}

const results: Record<string, unknown>[] = [];
for (const c of cases) {
	const t0 = Date.now();
	const { dir, base } = prepareRepo(c);
	const fullName = `local/${basename(dir)}`;
	const mirror = ws.mirrorPath(fullName);
	rmSync(mirror, { recursive: true, force: true });
	execFileSync("git", ["clone", "-q", "--bare", "--no-local", dir, mirror]);
	const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const co = await ws.checkout(fullName, `fun-${c.id}`, head, base);
	const scratch = `${co.worktree}.scratch`;
	mkdirSync(scratch, { recursive: true });
	const row: Record<string, unknown> = { id: c.id, known: c.known.length, confirmedKnown: c.known.filter((k) => k.confirmed).length };
	try {
		const diff = await prDiff(mirror, base, head);
		const changedPaths = AnchorMap.fromDiff(diff).changedPaths();
		const p: Prepared = {
			repo: fullName,
			worktree: co.worktree,
			mirror,
			mergeBase: base,
			headSha: head,
			baseSha: base,
			changedPaths,
			deltaPaths: changedPaths,
			deltaFrom: base,
			incremental: false,
			diff,
			base: await loadBaseConfig(mirror, base),
		};

		// ---- stage 1 (in parallel)
		const t1 = Date.now();
		const ocrP: Promise<OcrReviewOutcome> = (async () => {
			const s = saved?.results.find((r) => r.id === c.id)?.ocr?.full;
			if (s)
				return {
					status: "done",
					tokens: 0,
					seconds: 0,
					findings: s.map((x) => ({
						origin: { kind: "ai", reviewer: "ocr" },
						rule: "ocr.general",
						path: x.path,
						startLine: x.startLine,
						endLine: x.endLine,
						severity: (x.severity as Finding["severity"]) ?? "medium",
						title: x.title,
						body: x.body ?? x.title,
						blocking: false,
					})),
				} satisfies OcrReviewOutcome;
			return ocrReview({
				bin: "ocr",
				worktree: co.worktree,
				from: base,
				to: head,
				model: ROLES.ocr.chain[0]!.modelId,
				effort: ROLES.ocr.thinking,
				concurrency: Number(process.env.BB_OCR_CONCURRENCY ?? 4),
				exclude: [],
				scratch: join(scratch, "ocr"),
			});
		})();
		const scansP = toolsDir
			? runScanners(
					scannersFor({
						toolsDir,
						osvDbDir: join(config.BB_DATA_DIR, "osv-db"),
						osvMaxDbAgeMs: 30 * 24 * 3600_000,
						opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
						extra: ADVISORY_SCANNERS,
					}),
					{
						mirror,
						worktree: co.worktree,
						headSha: head,
						baseSha: base,
						mergeBase: base,
						changedPaths,
						baseFiles: {},
						bin: (n) => (existsSync(join(toolsDir, n)) ? join(toolsDir, n) : n),
					},
					join(scratch, "scan"),
				)
			: Promise.resolve([]);

		let den: DenoiseOutcome | undefined;
		let design: { status: string; findings: Finding[]; detail?: string } | undefined;
		let stage1: Finding[] = [];
		let stage1Seconds = 0;
		let ocrOut: OcrReviewOutcome | undefined;
		let scanSummary: string[] = [];
		let codemodeStats: unknown;
		const T = defineTask<null, { phase: "go" }, null>({
			name: `fun.${c.id}`,
			version: 1,
			initial: () => ({ phase: "go" }),
			phases: {
				go: async (_t, rt, cx) => {
					const [ocr, scans, des] = await Promise.all([
						ocrP,
						scansP,
						withDesign ? runDesignCheck(rt, p, cx) : Promise.resolve(undefined),
					]);
					ocrOut = ocr;
					design = des;
					scanSummary = scans.map((s) => `${s.scanner}:${s.completion}:${s.findings.length}`);
					stage1Seconds = Math.round((Date.now() - t1) / 1000);
					const fresh = (f: Finding) => f.meta?.preexisting !== true;
					const security = scans.filter((s) => s.security).flatMap((s) => s.findings.filter(fresh));
					const advisory = scans.filter((s) => !s.security).flatMap((s) => s.findings.filter(fresh));
					stage1 = [...ocr.findings, ...advisory, ...(des?.findings ?? [])];
					den = await denoise(
						rt,
						{
							key: `den-${c.id}`,
							candidates: stage1,
							protected: security,
							diff,
							title: "change",
							body: "",
							worktree: co.worktree,
							changedPaths,
						},
						cx,
					);
					await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), cx);
				},
			},
			abort: (_t, rt, cx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), cx),
		});
		const reg = createRegistry();
		reg.install(defineExtension({ name: "fun", tasks: [T] }));
		reg.install(ReviewerTools);
		reg.install(DenoiseTools);
		reg.install(DesignTools);
		reg.install(REVIEWER_CODEMODE);
		const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, ctx);
		const root = await h.root(ctx);
		const tid = await root.commit((tx: Tx) => tx.createTask(T, null, { ownership: { kind: "conversation" } }), ctx);
		h.resume();
		await h.waitForTask(tid, ctx);
		if (den?.conversationId !== undefined) codemodeStats = await transcriptStats(h, den.conversationId);
		await h.close(ctx);

		if (ocrOut?.quota) {
			console.log(`${c.id} STOP: model usage limit reached; not scoring a partial run`);
			row.error = "quota";
			results.push(row);
			writeFileSync(out, JSON.stringify({ results }, null, 2));
			process.exit(3);
		}
		// ---- score
		const after = applyDenoise(stage1, den);
		const shown = after.filter((f) => f.meta?.denoise !== "dropped");
		const medPlus = shown.filter((f) => f.severity !== "low");
		const s1 = score(c, stage1);
		const s2 = score(c, shown);
		const s2m = score(c, medPlus);
		const wronglyDropped = c.known
			.map((k, i) => ({ k, i }))
			.filter(({ i }) => s1.hit[i] && !s2.hit[i])
			.map(({ k }) => {
				const d = after.find((f) => f.meta?.denoise === "dropped" && near(k, f));
				return { known: `${k.path}:${k.line} ${k.label.slice(0, 140)}`, droppedAs: d?.title, reason: d?.meta?.denoiseReason };
			});
		Object.assign(row, {
			seconds: Math.round((Date.now() - t0) / 1000),
			stage1Seconds,
			ocr: { status: ocrOut?.status, detail: ocrOut?.detail, findings: ocrOut?.findings.length, seconds: ocrOut?.seconds, tokens: ocrOut?.tokens },
			scans: scanSummary,
			design: design ? { status: design.status, findings: design.findings.length, detail: design.detail } : undefined,
			denoise: den
				? { status: den.status, detail: den.detail, candidates: den.candidates, kept: den.kept, dropped: den.dropped, unjudged: den.unjudged, added: den.added.length, tokens: den.tokens, usd: +den.usd.toFixed(3), calls: den.calls }
				: undefined,
			codemode: codemodeStats,
			before: { findings: stage1.length, matched: s1.matched, confirmed: s1.confirmed },
			after: { findings: shown.length, matched: s2.matched, confirmed: s2.confirmed },
			afterMediumPlus: { findings: medPlus.length, matched: s2m.matched, confirmed: s2m.confirmed },
			wronglyDropped,
			kept: shown.map((f) => ({ sev: f.severity, src: f.origin.kind === "ai" ? f.origin.reviewer : f.origin.kind === "scanner" ? f.origin.tool : f.origin.kind, at: `${f.path}:${f.startLine}`, title: f.title, body: f.body })),
			dropped: after
				.filter((f) => f.meta?.denoise === "dropped")
				.map((f) => ({ src: f.origin.kind === "ai" ? f.origin.reviewer : f.origin.kind === "scanner" ? f.origin.tool : f.origin.kind, at: `${f.path}:${f.startLine}`, title: f.title, reason: f.meta?.denoiseReason })),
		});
		const cm = codemodeStats as { turns: number; scripts: number; directReadCalls: number } | undefined;
		console.log(
			`${c.id.padEnd(24)} known ${String(c.known.length).padStart(2)} | stage1 ${s1.matched} hit / ${stage1.length} | after ${s2.matched} / ${shown.length} (med+ ${s2m.matched} / ${medPlus.length}) | wrongly dropped ${wronglyDropped.length} | opus ${cm?.turns ?? "?"} turns, ${cm?.scripts ?? "?"} scripts, ${den?.calls ?? 0} reads | ${row.seconds}s${den?.status !== "done" ? ` DENOISE ${den?.status} ${den?.detail ?? ""}` : ""}${ocrOut?.status !== "done" ? ` OCR ${ocrOut?.status}` : ""}`,
		);
	} catch (e) {
		row.error = (e as Error).message.slice(0, 400);
		console.log(`${c.id} ERROR ${row.error}`);
	} finally {
		await ws.remove(co).catch(() => undefined);
		rmSync(scratch, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
	results.push(row);
	mkdirSync("eval/results", { recursive: true });
	writeFileSync(out, JSON.stringify({ results }, null, 2));
}

const sum = (k: string, f: string) =>
	results.reduce((s, r) => s + (((r[k] as Record<string, number> | undefined)?.[f] as number | undefined) ?? 0), 0);
const summary = {
	at: new Date().toISOString(),
	cases: results.length,
	known: results.reduce((s, r) => s + (r.known as number), 0),
	confirmedKnown: results.reduce((s, r) => s + (r.confirmedKnown as number), 0),
	before: { findings: sum("before", "findings"), matched: sum("before", "matched"), confirmed: sum("before", "confirmed") },
	after: { findings: sum("after", "findings"), matched: sum("after", "matched"), confirmed: sum("after", "confirmed") },
	afterMediumPlus: { findings: sum("afterMediumPlus", "findings"), matched: sum("afterMediumPlus", "matched"), confirmed: sum("afterMediumPlus", "confirmed") },
	wronglyDropped: results.reduce((s, r) => s + ((r.wronglyDropped as unknown[] | undefined)?.length ?? 0), 0),
	seconds: results.reduce((s, r) => s + ((r.seconds as number) ?? 0), 0),
	denoiseUsd: +sum("denoise", "usd").toFixed(2),
};
writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 1));
