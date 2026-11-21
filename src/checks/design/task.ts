/**
 * Design check (M7a): triage → design reviewer subagent with design tools → ≤7 findings in the summary's Design
 * section (never inline, never blocking).
 *
 *   design_extract  → jev.py extract (symbols + literals of the changed files)
 *   design_search   → OpenAI-embedding index of the DEFAULT branch (src/index/embed.ts) + rg on literals
 *   design_screen   → jev.py screen --hits (Jev pick-best + pair-screen, composite tiers)
 *
 * Triage and screen use the TS port (jev.ts, M7b; calibration in spikes/m7/calibrate.ts); BB_JEV_IMPL=py falls back to
 * jev.py. Extract still uses jev.py.
 * Triage: Without TYPESAFE_API_KEY the tier is "full" and screening is skipped (jev.py's own
 * no-key fallback); without an index the sweep is "degraded" (rg-only) and says so.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, configure, defineExtension, defineTool, type Tx } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { codemodeEnabled, REVIEWER_CODEMODE } from "../../agents/codemode.ts";
import { untrusted } from "../../agents/prompts.ts";
import { RetryLater, reportedTurn, settleAll } from "../../agents/subagent.ts";
import { bindReviewer, grepTool, listFilesTool, readFileTool, unbindReviewer } from "../../agents/tools.ts";
import { matchesAny } from "../../config/repo-config.ts";
import { commitValue } from "../../durable/util.ts";
import { git, isAncestor, showFile } from "../../git/workspace.ts";
import { buildSnapshot, loadSnapshot, search } from "../../index/embed.ts";
import { withTaskLimit } from "../../models/task-limit.ts";
import { splitDiff } from "../../review/diff-budget.ts";
import type { Finding } from "../../review/finding.ts";
import type { Prepared } from "../../review/pipeline.ts";
import { ROOT, services } from "../../runtime.ts";
import { asTool, removeTree, toolDir, toolEnv } from "../../tooluser.ts";
import { Jev } from "./jev.ts";
import { composeDesign, type DesignFinding } from "./report.ts";

const run = promisify(execFile);
const DIR = join(ROOT, "src/checks/design");
const JEV = join(DIR, "jev.py");

async function jev(args: string[], cwd: string): Promise<unknown> {
	const { stdout } = await run(...asTool("python3", ["-I", JEV, ...args, "--repo", cwd]), {
		cwd,
		maxBuffer: 64 << 20,
		timeout: 300_000,
		env: toolEnv({
			TYPESAFE_API_KEY: services().config.TYPESAFE_API_KEY ?? "",
			...(process.env.TYPESAFE_MODEL ? { TYPESAFE_MODEL: process.env.TYPESAFE_MODEL } : {}),
			...(process.env.TYPESAFE_BASE_URL ? { TYPESAFE_BASE_URL: process.env.TYPESAFE_BASE_URL } : {}),
			BB_JEV_QUESTIONS: join(DIR, "jev-questions.json"),
			DESIGN_REVIEW_CACHE: join(services().config.BB_DATA_DIR, "jev-cache"),
		}),
	});
	return JSON.parse(stdout);
}

type Hit = { file: string; start: number; end: number; p: number; via: string; text: string };
type Binding = {
	worktree: string;
	mirror: string;
	snapshotDir: string;
	degraded: string | null;
	scratch: string;
	/** design_search results by query id, merged across calls (also persisted to scratch/hits.json). */
	hits: Map<string, Hit[]>;
	result?: { report: string; findings: DesignFinding[] };
};
const designBindings = new Map<number, Binding>();

const extractTool = defineTool({
	name: "design_extract",
	description:
		"List exported/top-level symbols (with extents and first lines) and notable string literals in the given changed files.",
	parameters: obj({ files: arr(str()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		const out = await jev(["extract", "--new", ...args.files], b.worktree).catch((e: Error) => ({ error: e.message }));
		return { output: [{ type: "text", text: JSON.stringify(out).slice(0, 40_000) }] };
	},
});

const searchTool = defineTool({
	name: "design_search",
	description:
		"Find existing code on the default branch that does the same job. Give one sentence per behaviour (what the code does), optionally the new symbol's file/start/end so self-hits are removed, and literals to grep. Returns top candidates per sentence with similarity; full text is saved for design_screen.",
	parameters: obj({
		queries: arr(obj({ id: str(), sentence: str(), file: opt(str()), start: opt(int()), end: opt(int()) })),
		literals: opt(arr(str())),
	}),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		const result: Record<string, Hit[]> = {};
		const snap = await loadSnapshot(b.snapshotDir).catch(() => undefined);
		let semanticError: string | undefined;
		if (snap) {
			try {
				const hits = await search(
					snap,
					args.queries.map((q) => ({
						sentence: q.sentence,
						self: q.file && q.start && q.end ? { path: q.file, start: q.start, end: q.end } : undefined,
					})),
					15,
				);
				for (const [i, q] of args.queries.entries()) {
					// candidate text from the indexed revision the offsets belong to, not the PR checkout
					result[q.id] = await Promise.all(
						hits[i]!.map(async (h) => ({
							...h,
							via: "ck",
							text: await blobRange(b.mirror, snap.sha, h.file, h.start, h.end),
						})),
					);
				}
			} catch (e) {
				semanticError = `semantic search failed: ${(e as Error).message.slice(0, 200)}`;
				b.degraded = b.degraded ? `${b.degraded}; ${semanticError}` : semanticError;
			}
		}
		const lit: string[] = [];
		for (const l of args.literals ?? []) {
			try {
				const { stdout } = await run(...asTool("rg", ["--no-config", "-n", "-F", "--max-count", "5", "-e", l, "."]), {
					cwd: b.worktree,
					maxBuffer: 8 << 20,
					env: toolEnv(),
				});
				lit.push(`"${l}":\n${stdout.split("\n").slice(0, 8).join("\n")}`);
			} catch {
				/* no matches */
			}
		}
		for (const [id, hs] of Object.entries(result)) b.hits.set(id, hs);
		const tmp = join(b.scratch, `hits.json.${randomUUID()}.tmp`);
		await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(b.hits)));
		await fs.rename(tmp, join(b.scratch, "hits.json"));
		const summary = Object.fromEntries(
			Object.entries(result).map(([id, hs]) => [
				id,
				hs.slice(0, 5).map((h) => `${h.file}:${h.start}-${h.end} (${h.p})`),
			]),
		);
		return {
			output: [
				{
					type: "text",
					text: `${snap && !semanticError ? "" : `DEGRADED SWEEP: ${semanticError ?? b.degraded ?? "no similarity index for this repo yet"}; only literal grep ran.\n`}${JSON.stringify(summary, null, 1)}${lit.length ? `\n\nLiteral matches:\n${lit.join("\n\n")}` : ""}`,
				},
			],
		};
	},
});

const screenTool = defineTool({
	name: "design_screen",
	description:
		"Screen design_search candidates for one query id against the new code range (FILE:START-END). Returns ranked candidates with tiers strong/review/drop.",
	parameters: obj({ id: str(), newCode: str() }),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		if (b.hits.size === 0) {
			const saved = JSON.parse(await fs.readFile(join(b.scratch, "hits.json"), "utf8").catch(() => "{}")) as Record<
				string,
				Hit[]
			>;
			for (const [id, hs] of Object.entries(saved)) b.hits.set(id, hs);
		}
		const hits = b.hits.get(args.id);
		if (!hits)
			return {
				output: [
					{ type: "text", text: JSON.stringify({ error: `unknown query id ${args.id}: run design_search first` }) },
				],
			};
		let out: unknown;
		if (process.env.BB_JEV_IMPL === "py") {
			const hitsFile = join(b.scratch, `hits-${args.id.replace(/\W/g, "_")}.json`);
			await fs.writeFile(hitsFile, JSON.stringify(hits));
			out = await jev(["screen", "--new-code", args.newCode, "--hits", hitsFile], b.worktree).catch((e: Error) => ({
				error: e.message,
			}));
		} else
			out = await screenWithPort(b.worktree, args.newCode, hits).catch((e: Error) => ({
				new_code: args.newCode,
				screened: false,
				reason: `jev unavailable: ${e.message.slice(0, 200)}`,
				ranked: hits.slice(0, 3).map((h) => ({ ...h, tier: "review" })),
			}));
		return { output: [{ type: "text", text: JSON.stringify(out).slice(0, 20_000) }] };
	},
});

const submitTool = defineTool({
	name: "submit_design",
	description:
		"Submit the design review: the markdown report (≤7 findings, or a clean verdict) and the structured findings. Call exactly once.",
	parameters: obj({
		report: str(),
		findings: arr(
			obj({
				lens: str(),
				path: str(),
				line: int(),
				title: str(),
				principle: str(),
				refactoring: str(),
				cost: union([lit("small"), lit("medium"), lit("large")]),
			}),
		),
	}),
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number);
		if (b) {
			b.result = { report: args.report, findings: args.findings.slice(0, 7) as DesignFinding[] };
			// durable before acknowledging: a restart after the conversation finishes reloads it (see designArea)
			const tmp = join(b.scratch, `result.json.${randomUUID()}.tmp`);
			await fs.writeFile(tmp, JSON.stringify(b.result));
			await fs.rename(tmp, join(b.scratch, "result.json"));
		}
		return { output: [{ type: "text", text: "submitted" }], control: { terminate: true } };
	},
});

/** With code mode on, the model gets codemode + submit_design; scripts call the read/search/screen tools. */
const DESIGN_MODEL_TOOLS = { remove: [readFileTool, grepTool, listFilesTool, extractTool, searchTool, screenTool] };
const DESIGN_CODEMODE_HINT = `\n\n## Tools\nUse the \`codemode\` tool for all reading and searching: one script per step that runs every call you need in parallel\n(\`tools.read_file\`, \`tools.grep\`, \`tools.list_files\`, \`tools.design_extract\`, \`tools.design_search\`, \`tools.design_screen\`),\nprinting only what matters. Call \`submit_design\` directly.`;

export const DesignTools = defineExtension({
	name: "bb.design",
	tools: [readFileTool, grepTool, listFilesTool, extractTool, searchTool, screenTool, submitTool],
});

async function screenWithPort(
	root: string,
	newCode: string,
	hits: { file: string; start: number; end: number; text: string; p?: number }[],
) {
	const m = /^(.*):(\d+)-(\d+)$/.exec(newCode);
	const code = m ? await readRange(root, m[1]!, Number(m[2]), Number(m[3])) : newCode;
	return new Jev(services().models, undefined, services().config.TYPESAFE_API_KEY).screen(code, hits);
}

const sliceRange = (t: string, start: number, end: number) =>
	t
		.split("\n")
		.slice(start - 1, end)
		.join("\n")
		.slice(0, 1500);

/** A range of a worktree file. Model-supplied paths: only regular files that resolve inside the worktree. */
async function readRange(root: string, path: string, start: number, end: number): Promise<string> {
	try {
		const base = await fs.realpath(root);
		const real = await fs.realpath(resolve(base, path));
		const rel = relative(base, real);
		if (!rel || rel.startsWith("..") || isAbsolute(rel) || !(await fs.stat(real)).isFile()) return "";
		return sliceRange(await fs.readFile(real, "utf8"), start, end);
	} catch {
		return "";
	}
}

/** A range of a file at `sha` in the mirror (the indexed revision). */
async function blobRange(mirror: string, sha: string, path: string, start: number, end: number): Promise<string> {
	return sliceRange((await showFile(mirror, sha, path)) ?? "", start, end);
}

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
type RT = any;
/** The diff one design conversation reads; a bigger area is reviewed in several parts. */
const DESIGN_DIFF_BUDGET = 150_000;
type DesignOutcome = {
	status: "done" | "skipped" | "degraded" | "failed" | "disabled";
	markdown?: string;
	detail?: string;
	findings: Finding[];
};

export async function runDesignCheck(runtime: RT, p: Prepared, context: Context): Promise<DesignOutcome> {
	// the repo opted out of AI: no classifier, embedding or model calls
	if (!p.base.config.ai) return { status: "disabled", detail: "ai: false in repo config", findings: [] };
	const s = services();
	const isSource = (f: string) => /\.(ts|tsx|js|jsx|mjs|py|go)$/.test(f);
	// the same filtering the area planner applies (repo exclude, generated/lock/build files), also when the PR is
	// small enough to be one area
	const skipped = new Set([...p.plan.skipped, ...p.plan.excluded]);
	const files = p.deltaPaths.filter((f) => isSource(f) && !skipped.has(f) && !matchesAny(f, p.base.config.exclude));
	if (files.length === 0) return { status: "skipped", detail: "no source files changed", findings: [] };
	const snapshotDir = join(s.config.paths.index, p.repo.replace("/", "__"));
	// 1. triage on the PR diff (jev.py runs in the worktree: base...HEAD)
	const triage: { tier: string; structure?: number; reason?: string } =
		process.env.BB_JEV_IMPL === "py"
			? ((await jev(["triage-diff", "--base", p.mergeBase], p.worktree).catch((e: Error) => ({
					tier: "full",
					reason: e.message,
				}))) as { tier: string; structure?: number; reason?: string })
			: await new Jev(s.models, undefined, s.config.TYPESAFE_API_KEY).triage(
					await git(p.mirror, ["diff", "--stat", `${p.mergeBase}..${p.headSha}`]),
					await git(p.mirror, ["diff", "-U0", `${p.mergeBase}..${p.headSha}`]),
				);
	if (triage.tier === "skip")
		return { status: "skipped", detail: `skipped by triage (structure ${triage.structure ?? "?"})`, findings: [] };
	// 2. ensure the index is of the current default branch (built lazily; incremental thanks to the vector cache).
	// `defaultSha` is the default branch's tip for every PR. Never seed from a stacked PR's merge base: that commit is on
	// the parent PR's branch, and the forward-only rule would then refuse every later refresh. A checkpoint from an
	// older version (no defaultSha) of a stacked PR keeps whatever snapshot exists.
	let degraded: string | null = null;
	const current = (await fs.readFile(join(snapshotDir, "current"), "utf8").catch(() => "")).trim();
	const want = p.defaultSha ?? (p.stackedOn ? undefined : p.baseSha);
	// only move forward: a review of a PR on an older base must not roll the shared index back
	const target =
		want && want !== current && (!current || (await isAncestor(p.mirror, current, want).catch(() => false)))
			? want
			: undefined;
	if (target) {
		if (!process.env.OPENAI_API_KEY) degraded = current ? null : "OPENAI_API_KEY not set";
		else
			await buildSnapshot(p.mirror, target, snapshotDir, {
				cacheDir: join(s.config.paths.index, "cache"),
				signal: runtime.signal,
				// re-checked under the build lock: another review may have moved the index past `target` meanwhile
				forwardOnly: (cur) => isAncestor(p.mirror, cur, target).catch(() => false),
			}).catch((e: Error) => {
				if (runtime.signal.aborted) throw e;
				degraded = `index ${current ? "refresh" : "build"} failed: ${e.message.slice(0, 200)}`;
			});
	}
	// 3. design reviewer subagent(s): one per review area on big PRs, so a large change gets focused structural review
	const pick = await s.admission.pick("design");
	if ("unavailable" in pick) {
		if (pick.retryAt !== undefined) throw new RetryLater(pick.retryAt, pick.unavailable);
		return { status: "failed", detail: pick.unavailable, findings: [] };
	}
	const model = pick.model;
	const thinking = pick.thinking;
	const planned = (
		p.plan.areas.filter((a) => !a.aux).length > 1
			? p.plan.areas.filter((a) => !a.aux)
			: [{ name: "the whole change", paths: files, lines: 0 }]
	)
		.map((a) => ({ name: a.name, paths: a.paths.filter(isSource) }))
		.filter((a) => a.paths.length > 0);
	// every changed line is read: an area whose diff doesn't fit one prompt is reviewed in several parts (split at
	// files, then hunks), one conversation each
	const areas: { name: string; paths: string[]; diff: string; of: number }[] = [];
	for (const a of planned) {
		const diff = await git(p.mirror, [
			"--literal-pathspecs",
			"diff",
			"--no-color",
			"-M",
			`${p.deltaFrom}..${p.headSha}`,
			"--",
			...a.paths,
		]);
		const split = splitDiff(diff, DESIGN_DIFF_BUDGET);
		for (const [k, d] of split.entries()) {
			const own = d.paths.filter((f) => a.paths.includes(f));
			areas.push({
				name: split.length > 1 ? `${a.name} (part ${k + 1} of ${split.length})` : a.name,
				paths: own.length ? own : a.paths,
				diff: d.text,
				of: split.length,
			});
		}
	}
	const persona = await fs.readFile(join(DIR, "persona.md"), "utf8");
	const principles = await fs.readFile(join(DIR, "principles.md"), "utf8");
	const results: {
		name: string;
		result?: { report: string; findings: DesignFinding[] };
		error?: string;
		/** e.g. a semantic search failure inside this area's sweep */
		degraded?: string | null;
	}[] = [];
	const queue = areas.map((area, i) => ({ area, i }));
	await settleAll(
		Array.from({ length: Math.min(Number(process.env.BB_DESIGN_PARALLEL ?? 3), queue.length) }, async () => {
			for (let job = queue.shift(); job; job = queue.shift()) results.push(await designArea(job.area, job.i));
		}),
	);
	async function designArea(area: (typeof areas)[number], i: number): Promise<(typeof results)[number]> {
		const scratch = join(p.worktree, "..", `${p.worktree.split("/").pop()}.design-${i}`);
		toolDir(scratch);
		const memoKey = areas.length > 1 ? `design:conv:${i}` : "design:conv";
		const done = (await runtime.memo(`${memoKey}:result`, context)) as Binding["result"] | undefined;
		if (done) return { name: area.name, result: done };
		// a turn that settled without a result must not be replayed: its requestId is idempotent, so a rerun would get the
		// old failure back forever. Each failed round gets a write-once marker and a fresh conversation and request id.
		const failedKey = (n: number) => `${memoKey}:failed:${n}`;
		let round = 0;
		while (await runtime.memo(failedKey(round), context)) round++;
		const settledFailure = () => runtime.memo(failedKey(round), true, context);
		const convKey = round ? `${memoKey}:r${round}` : memoKey;
		const requestId = `design:${p.headSha}:${i}${round ? `:r${round}` : ""}`;
		const conversationId =
			(await runtime.memo(convKey, context)) ??
			(await runtime.memo(
				convKey,
				await commitValue(
					runtime,
					async (tx: Tx) => {
						const c = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
						await configure(tx, c.id, {
							model,
							thinkingLevel: thinking,
							extensions: codemodeEnabled() ? [DesignTools, REVIEWER_CODEMODE] : [DesignTools],
							...(codemodeEnabled() ? { modelTools: DESIGN_MODEL_TOOLS } : {}),
							instructions: `${persona}\n\n## Principles\n${principles}${codemodeEnabled() ? DESIGN_CODEMODE_HINT : ""}`,
							cwd: p.worktree,
							maxTurns: 40,
						});
						return c.id as number;
					},
					context,
				),
				context,
			));
		const binding: Binding = {
			worktree: p.worktree,
			mirror: p.mirror,
			snapshotDir,
			degraded,
			scratch,
			hits: new Map(),
		};
		designBindings.set(conversationId as number, binding);
		bindReviewer(conversationId as number, p.worktree);
		try {
			const others = areas
				.filter((_, j) => j !== i)
				.map(
					(o) =>
						`- ${o.name}: ${o.paths.slice(0, 10).join(", ")}${o.paths.length > 10 ? `, … (${o.paths.length - 10} more)` : ""}`,
				)
				.join("\n");
			const scope =
				areas.length > 1
					? `This change is large, so its design review is split into ${areas.length} areas. Yours is area ${i + 1} (named in the block below). Review the structure of these files in depth; other reviewers cover the other areas, but do look across the boundary for duplication and misplaced responsibilities.\n\n${untrusted("area", area.name)}\n\nOther areas:\n${untrusted("other-areas", others)}\n\n`
					: "";
			await withTaskLimit(runtime.taskId as number, "design", () =>
				s.admission.with(
					model.provider,
					() =>
						reportedTurn(runtime, model.provider, conversationId as number, requestId, context, async () => {
							const conv = await runtime.conversation(conversationId as ConversationId, context);
							const sub = await conv.submit(
								{
									type: "input",
									requestId,
									content: `${scope}Design review of this change (triage tier: ${triage.tier}${triage.tier === "light" ? ": run the Reuse lens only" : ""}).\nChanged source files (one per line):\n${untrusted("files", area.paths.join("\n"))}\n\n${area.of > 1 ? "This area's diff is split into parts reviewed separately; yours is the part below. Review all of it, and read the other parts' code whenever the structure crosses into it.\n\n" : ""}${untrusted("diff", area.diff)}`,
								},
								context,
							);
							return sub.wait(context);
						}),
					runtime.signal,
				),
			);
			// a rerun after a restart finds the request already answered: the submission was saved before it was acked
			binding.result ??= await fs
				.readFile(join(scratch, "result.json"), "utf8")
				.then((t) => JSON.parse(t) as Binding["result"])
				.catch(() => undefined);
			if (!binding.result) {
				await settledFailure();
				return { name: area.name, error: "ended without submit_design" };
			}
			await runtime.memo(`${memoKey}:result`, binding.result, context);
			return { name: area.name, result: binding.result, degraded: binding.degraded };
		} catch (e) {
			if (runtime.signal.aborted || e instanceof RetryLater) throw e;
			await settledFailure();
			return { name: area.name, error: (e as Error).message.slice(0, 200) };
		} finally {
			designBindings.delete(conversationId as number);
			unbindReviewer(conversationId as number);
			await removeTree(scratch).catch(() => undefined);
		}
	}
	const ok = results.filter((r) => r.result);
	if (ok.length === 0)
		return {
			status: "failed",
			detail: results
				.map((r) => `${r.name}: ${r.error}`)
				.join("; ")
				.slice(0, 400),
			findings: [],
		};
	// at most 7 findings across all areas, each with its whole report section (never sliced mid-finding)
	const composed = composeDesign(
		ok.map((r) => ({ name: r.name, report: r.result!.report, findings: r.result!.findings })),
		{ multiArea: areas.length > 1 },
	);
	const findings: Finding[] = composed.kept.map(({ area, finding: f }) => ({
		origin: { kind: "design" as const },
		rule: `design.${f.lens.toLowerCase()}`,
		path: f.path,
		startLine: f.line,
		endLine: f.line,
		severity: "low" as const,
		category: "design",
		title: f.title,
		body: `${f.principle} → ${f.refactoring} (${f.cost})`,
		blocking: false,
		meta: areas.length > 1 ? { area } : {},
	}));
	const failed = results.filter((r) => !r.result);
	const notes = [
		...new Set([degraded, ...results.map((r) => r.degraded)].filter(Boolean)),
		failed.length ? `${failed.length}/${results.length} area(s) failed: ${failed.map((f) => f.name).join(", ")}` : null,
	]
		.filter(Boolean)
		.join("; ");
	return {
		status: notes ? "degraded" : "done",
		...(composed.markdown ? { markdown: composed.markdown } : {}),
		...(notes ? { detail: notes } : {}),
		findings,
	};
}
