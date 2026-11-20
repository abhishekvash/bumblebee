/**
 * Funnel eval on known issues (eval/cases/known.json), iterating on the Opus stages without spending ChatGPT quota:
 *   stage 1 (frozen): native OCR comments read from a saved OCR session log (~/.opencodereview/sessions), plus local
 *                     scanners when BB_TOOLS_DIR is set. Pass --run-ocr to run OCR live instead.
 *   Opus hunter:      independent review, blind to OCR (skip with --no-hunt).
 *   Opus verifier:    checks OCR/linter claims against the code (skip with --no-verify).
 * Scores: recall on known issues at each layer, inline vs summary vs refuted, wrongly refuted known issues, Opus-only
 * hits, and how Opus used code mode (turns, scripts, reads per script).
 *
 *   node eval/funnel.ts --case a,b [--no-hunt] [--no-verify] [--run-ocr] [--repeat N] [--out eval/results/funnel.json]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { REVIEWER_CODEMODE } from "../src/agents/codemode.ts";
import { ConsolidateTools, type ConsolidateOutcome, consolidate } from "../src/agents/consolidate.ts";
import { HuntTools, type HuntOutcome, hunt } from "../src/agents/hunt.ts";
import { ReviewerTools } from "../src/agents/tools.ts";
import { VerifyTools, type VerifyOutcome, verifyClaims } from "../src/agents/verify.ts";
import { loadConfig } from "../src/config/env.ts";
import { devCredentials } from "../src/dryrun.ts";
import { prDiff, Workspace } from "../src/git/workspace.ts";
import { AnchorMap } from "../src/github/diff.ts";
import { log } from "../src/log.ts";
import { Admission } from "../src/models/admission.ts";
import { createBumblebeeModels, ROLES } from "../src/models/index.ts";
import { type Finding, SEVERITY_RANK } from "../src/review/finding.ts";
import { applyFunnel, claimsFor, finalizeFunnel } from "../src/review/funnel.ts";
import { type OcrComment, ocrFindings, ocrReview } from "../src/review/ocr-review.ts";
import { ROOT, setServices } from "../src/runtime.ts";
import { ADVISORY_SCANNERS } from "../src/scanners/advisory.ts";
import { runScanners, scannersFor } from "../src/scanners/registry.ts";
import type { ScanResult } from "../src/scanners/types.ts";

type Known = { path: string; line: number; label: string; source: string; confirmed: boolean };
type KCase = { id: string; repo: string; from: string; to: string; paths?: string[]; known: Known[]; title?: string; body?: string };

const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const out = opt("--out") ?? "eval/results/funnel.json";
const doHunt = !args.includes("--no-hunt");
const doVerify = !args.includes("--no-verify");
const runOcr = args.includes("--run-ocr");
const doConsolidate = !args.includes("--no-consolidate");
const repeat = Number(opt("--repeat") ?? 1);
let cases = JSON.parse(readFileSync("eval/cases/known.json", "utf8")) as KCase[];
if (opt("--case")) {
	const ids = new Set(opt("--case")!.split(","));
	cases = cases.filter((c) => ids.has(c.id));
}
const TAG = process.env.BB_CMP_TAG ?? "bb-fun";
const toolsDir = process.env.BB_TOOLS_DIR;
const config = loadConfig({ ...process.env, BB_DATA_DIR: join(tmpdir(), "bb-fun-eval"), BB_CREDENTIALS: devCredentials() });
const models = await createBumblebeeModels(config);
const ws = new Workspace(config.paths.mirrors, config.paths.worktrees);
const scannerSettings = {
	...(toolsDir ? { toolsDir } : {}),
	osvDbDir: join(config.BB_DATA_DIR, "osv-db"),
	osvMaxDbAgeMs: 30 * 24 * 3600_000,
	opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
	extra: ADVISORY_SCANNERS,
};
setServices({
	config,
	log,
	models,
	admission: new Admission(models),
	workspace: ws,
	scanners: scannerSettings,
	github: () => ({}) as never,
	botLogin: "*",
	settings: { maxReviews: 1, paused: false, debounceMs: 0 },
});

/** The newest OCR session log for this case with the most comments, preferring the configured OCR model. */
function savedOcr(id: string): { comments: OcrComment[]; model: string; file: string } | undefined {
	const root = join(homedir(), ".opencodereview/sessions");
	const best: { comments: OcrComment[]; model: string; file: string; mtime: number }[] = [];
	for (const d of readdirSync(root).filter((d) => d.endsWith(id) || d.includes(`-${id}-`))) {
		for (const f of readdirSync(join(root, d)).filter((f) => f.endsWith(".jsonl"))) {
			const file = join(root, d, f);
			const comments: OcrComment[] = [];
			let model = "";
			for (const line of readFileSync(file, "utf8").split("\n")) {
				if (!line.includes('"review_item_done"')) continue;
				const x = JSON.parse(line) as { comments?: OcrComment[]; model?: string };
				comments.push(...(x.comments ?? []));
				model ||= x.model ?? "";
			}
			if (comments.length) best.push({ comments, model, file, mtime: statSync(file).mtimeMs });
		}
	}
	const want = ROLES.ocr.chain[0]!.modelId;
	best.sort((a, b) => Number(b.model === want) - Number(a.model === want) || b.mtime - a.mtime);
	return best[0];
}

function prepareRepo(c: KCase): { dir: string; base: string } {
	const dir = join(tmpdir(), `${TAG}-${c.id}`);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const g = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", maxBuffer: 256 << 20 });
	g("init", "-q", "-b", "main");
	const exportTree = (sha: string) => {
		const files = execFileSync("git", ["-C", c.repo, "ls-tree", "-r", "--name-only", sha], {
			encoding: "utf8",
			maxBuffer: 64 << 20,
		})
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
	const empty = execFileSync("git", ["-C", c.repo, "hash-object", "-t", "tree", "/dev/null"], {
		encoding: "utf8",
	}).trim();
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

type Loc = { path: string; startLine: number; endLine: number };
const near = (k: Known, f: Loc) => f.path === k.path && k.line >= f.startLine - 3 && k.line <= f.endLine + 3;
const hits = (c: KCase, fs: readonly Loc[]) => c.known.map((k) => fs.some((f) => near(k, f)));
const count = (h: boolean[]) => h.filter(Boolean).length;
const src = (f: Finding) => (f.origin.kind === "ai" ? f.origin.reviewer : f.origin.kind === "scanner" ? f.origin.tool : f.origin.kind);

/** How an Opus conversation used code mode, read from its transcript. */
async function transcriptStats(h: Harness, ids: readonly number[]) {
	let turns = 0;
	let scripts = 0;
	let direct = 0;
	const perScript: number[] = [];
	for (const id of ids) {
		const conv = await h.conversation(id as never, ctx);
		let cursor: unknown;
		do {
			// biome-ignore lint/suspicious/noExplicitAny: transcript shape
			const page: any = await conv!.entries({ order: "ascending" }, 200, cursor as never, ctx);
			for (const e of page.items)
				for (const m of e.model ?? []) {
					if (m.role !== "assistant") continue;
					turns++;
					for (const c of m.content ?? []) {
						if (c.type !== "toolCall") continue;
						if (c.name === "codemode") {
							scripts++;
							perScript.push((String(c.arguments?.code ?? "").match(/tools\.(read_file|grep|list_files)\s*\(/g) ?? []).length);
						} else if (!c.name.startsWith("submit_")) direct++;
					}
				}
			cursor = page.next;
		} while (cursor);
	}
	return { conversations: ids.length, turns, scripts, directReadCalls: direct, readCallSitesPerScript: perScript };
}

const results: Record<string, unknown>[] = [];
for (const c of cases)
	for (let rep = 0; rep < repeat; rep++) {
		const t0 = Date.now();
		const row: Record<string, unknown> = {
			id: c.id,
			rep,
			known: c.known.length,
			confirmedKnown: c.known.filter((k) => k.confirmed).length,
		};
		const { dir, base } = prepareRepo(c);
		const fullName = `local/${basename(dir)}`;
		const mirror = ws.mirrorPath(fullName);
		rmSync(mirror, { recursive: true, force: true });
		execFileSync("git", ["clone", "-q", "--bare", "--no-local", dir, mirror]);
		const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
		const co = await ws.checkout(fullName, `fun-${c.id}-${rep}`, head, base);
		const scratch = `${co.worktree}.scratch`;
		mkdirSync(scratch, { recursive: true });
		try {
			const diff = await prDiff(mirror, base, head);
			const changedPaths = AnchorMap.fromDiff(diff).changedPaths();
			const diffFor = (paths: readonly string[]) => prDiff(mirror, base, head, paths);

			// stage 1: frozen OCR + scanners
			let ocr: Finding[];
			let ocrSource: string;
			if (runOcr) {
				const r = await ocrReview({
					bin: "ocr",
					worktree: co.worktree,
					from: base,
					to: head,
					model: ROLES.ocr.chain[0]!.modelId,
					effort: ROLES.ocr.thinking,
					concurrency: Number(process.env.BB_OCR_CONCURRENCY ?? 2),
					exclude: [],
					scratch: join(scratch, "ocr"),
				});
				if (r.quota) {
					console.log(`${c.id} STOP: model usage limit reached`);
					process.exit(3);
				}
				ocr = r.findings;
				ocrSource = `live ${ROLES.ocr.chain[0]!.modelId} (${r.status})`;
			} else {
				const s = savedOcr(c.id);
				if (!s) {
					console.log(`${c.id} SKIP: no saved OCR session (use --run-ocr)`);
					continue;
				}
				ocr = ocrFindings(s.comments).filter((f) => changedPaths.includes(f.path));
				ocrSource = `saved ${s.model} ${basename(s.file).slice(0, 8)}`;
			}
			const scans: ScanResult[] = toolsDir
				? await runScanners(
						scannersFor(scannerSettings),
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
				: [];
			const claims = claimsFor(scans, { status: "done", findings: ocr, tokens: 0, seconds: 0 }, null);

			let verified: VerifyOutcome | null = null;
			let hunted: HuntOutcome | null = null;
			let consolidated: ConsolidateOutcome | null = null;
			let stats: Record<string, unknown> = {};
			const T = defineTask<null, { phase: "go" }, null>({
				name: `fun.${c.id}.${rep}`,
				version: 1,
				initial: () => ({ phase: "go" }),
				phases: {
					go: async (_t, rt, cx) => {
						const pr = { title: c.title ?? "change", body: c.body ?? "" };
						[verified, hunted] = await Promise.all([
							doVerify
								? verifyClaims(rt, { key: `v-${c.id}-${rep}`, candidates: claims, diffFor, ...pr, worktree: co.worktree }, cx)
								: Promise.resolve(null),
							doHunt
								? hunt(rt, { key: `h-${c.id}-${rep}`, changedPaths, diff, diffFor, ...pr, worktree: co.worktree }, cx)
								: Promise.resolve(null),
						]);
						if (doConsolidate) {
							const advisory = scans.filter((s) => !s.security).flatMap((s) => s.findings);
							const pool = applyFunnel([...ocr, ...advisory], { verify: verified, hunt: hunted });
							consolidated = await consolidate(
								rt,
								{ key: `k-${c.id}-${rep}`, findings: pool, worktree: co.worktree, title: pr.title, minSeverity: "medium" },
								cx,
							);
						}
						await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), cx);
					},
				},
				abort: (_t, rt, cx) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), cx),
			});
			const reg = createRegistry();
			reg.install(defineExtension({ name: "fun", tasks: [T] }));
			reg.install(ReviewerTools);
			reg.install(VerifyTools);
			reg.install(HuntTools);
			reg.install(ConsolidateTools);
			reg.install(REVIEWER_CODEMODE);
			const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, ctx);
			const root = await h.root(ctx);
			const tid = await root.commit((tx: Tx) => tx.createTask(T, null, { ownership: { kind: "conversation" } }), ctx);
			h.resume();
			await h.waitForTask(tid, ctx);
			const v = verified as VerifyOutcome | null;
			const hu = hunted as HuntOutcome | null;
			const ko = consolidated as ConsolidateOutcome | null;
			stats = {
				verify: v ? await transcriptStats(h, v.conversations) : null,
				hunt: hu ? await transcriptStats(h, hu.conversations) : null,
				consolidate: ko?.conversationId !== undefined ? await transcriptStats(h, [ko.conversationId]) : null,
			};
			await h.close(ctx);

			// score
			const security = scans.filter((s) => s.security).flatMap((s) => s.findings);
			const all = finalizeFunnel([...security, ...claims], { verify: v, hunt: hu, consolidate: ko });
			const vs = (f: Finding) => f.meta?.verify as string | undefined;
			const pl = (f: Finding) => f.meta?.placement as string | undefined;
			const inline = all.filter((f) =>
				f.blocking ||
				(pl(f) !== undefined
					? pl(f) === "inline"
					: vs(f) !== "refuted" && vs(f) !== "unverified" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium),
			);
			const summary = all.filter((f) => !inline.includes(f) && vs(f) !== "refuted" && pl(f) !== "merged");
			const mergedCount = all.filter((f) => pl(f) === "merged").length;
			const refuted = all.filter((f) => vs(f) === "refuted");
			const huntOnly = all.filter((f) => src(f) === "hunt");
			const hStage1 = hits(c, claims);
			const hInline = hits(c, inline);
			const hShown = hits(c, [...inline, ...summary, ...all.filter((f) => pl(f) === "merged")]);
			const hHunt = hits(c, hu?.findings ?? []);
			const wronglyRefuted = c.known
				.map((k, i) => ({ k, i }))
				.filter(({ i }) => hStage1[i] && !hShown[i])
				.map(({ k }) => {
					const f = refuted.find((x) => near(k, x));
					return { known: `${k.path}:${k.line} ${k.label.slice(0, 120)}`, as: f?.title, quote: f?.meta?.quote };
				});
			const huntUnique = c.known.filter((_, i) => hHunt[i] && !hStage1[i]).map((k) => `${k.path}:${k.line}`);
			Object.assign(row, {
				seconds: Math.round((Date.now() - t0) / 1000),
				ocrSource,
				scans: scans.map((s) => `${s.scanner}:${s.completion}:${s.findings.length}`),
				claims: claims.length,
				verify: v && {
					status: v.status,
					detail: v.detail,
					chunks: v.chunks,
					reruns: v.reruns,
					reads: v.reads,
					invalidRefutations: v.invalidRefutations,
					confirmed: Object.values(v.checks).filter((x) => x.status === "confirmed").length,
					unverified: Object.values(v.checks).filter((x) => x.status === "unverified").length,
					refuted: Object.values(v.checks).filter((x) => x.status === "refuted").length,
					unchecked: claims.length - Object.keys(v.checks).length,
					usd: +v.usd.toFixed(3),
				},
				hunt: hu && {
					status: hu.status,
					detail: hu.detail,
					ledgerRows: hu.ledgerRows,
					failingRows: hu.failingRows,
					findings: hu.findings.length,
					unverified: hu.unverified,
					reads: hu.reads,
					usd: +hu.usd.toFixed(3),
				},
				codemode: stats,
				recall: {
					stage1: count(hStage1),
					inline: count(hInline),
					shown: count(hShown),
					hunt: count(hHunt),
					huntUnique: huntUnique.length,
				},
				consolidate: ko && { status: ko.status, detail: ko.detail, findings: ko.findings, groups: ko.groups, inline: ko.inline, merged: ko.merged, forced: ko.forced, missing: ko.missing, usd: +ko.usd.toFixed(3) },
				comments: { inline: inline.length, summary: summary.length, merged: mergedCount, refuted: refuted.length, huntOnly: huntOnly.length },
				wronglyRefuted,
				huntUnique,
				inline: inline.map((f) => ({ sev: f.severity, src: src(f), v: vs(f), at: `${f.path}:${f.startLine}`, title: f.title, body: f.body })),
				summaryList: summary.map((f) => ({ sev: f.severity, src: src(f), v: vs(f), at: `${f.path}:${f.startLine}`, title: f.title })),
				refutedList: refuted.map((f) => ({ src: src(f), at: `${f.path}:${f.startLine}`, title: f.title, why: f.meta?.refutation, quote: f.meta?.quote })),
			});
			const vst = stats.verify as { turns: number; scripts: number } | null;
			const hst = stats.hunt as { turns: number; scripts: number } | null;
			console.log(
				`${c.id.padEnd(24)}#${rep} known ${String(c.known.length).padStart(2)} | stage1 ${count(hStage1)}/${claims.length} | inline ${count(hInline)}/${inline.length} | shown ${count(hShown)}/${inline.length + summary.length} | refuted ${refuted.length} (wrong ${wronglyRefuted.length}) | hunt ${count(hHunt)} hit/${hu?.findings.length ?? 0} (+${huntUnique.length} new) | verify ${vst?.turns ?? "-"}t/${vst?.scripts ?? "-"}s/${v?.reads ?? 0}r hunt ${hst?.turns ?? "-"}t/${hst?.scripts ?? "-"}s/${hu?.reads ?? 0}r | ${row.seconds}s`,
			);
		} catch (e) {
			row.error = (e as Error).stack?.slice(0, 600);
			console.log(`${c.id} ERROR ${(e as Error).message.slice(0, 300)}`);
		} finally {
			await ws.remove(co).catch(() => undefined);
			rmSync(scratch, { recursive: true, force: true });
			rmSync(dir, { recursive: true, force: true });
		}
		results.push(row);
		mkdirSync("eval/results", { recursive: true });
		writeFileSync(out, JSON.stringify({ results }, null, 2));
	}

const tot = (k: string, f: string) =>
	results.reduce((s, r) => s + (((r[k] as Record<string, number> | undefined)?.[f] as number | undefined) ?? 0), 0);
const summary = {
	at: new Date().toISOString(),
	runs: results.length,
	known: results.reduce((s, r) => s + (r.known as number), 0),
	recall: Object.fromEntries(["stage1", "inline", "shown", "hunt", "huntUnique"].map((f) => [f, tot("recall", f)])),
	comments: Object.fromEntries(["inline", "summary", "merged", "refuted", "huntOnly"].map((f) => [f, tot("comments", f)])),
	wronglyRefuted: results.reduce((s, r) => s + ((r.wronglyRefuted as unknown[] | undefined)?.length ?? 0), 0),
	invalidRefutations: tot("verify", "invalidRefutations"),
	usd: +(tot("verify", "usd") + tot("hunt", "usd") + tot("consolidate", "usd")).toFixed(2),
	seconds: results.reduce((s, r) => s + ((r.seconds as number) ?? 0), 0),
};
writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 1));
