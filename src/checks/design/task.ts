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
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, configure, defineExtension, defineTool, type Tx } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { codemodeEnabled, REVIEWER_CODEMODE } from "../../agents/codemode.ts";
import { untrusted } from "../../agents/prompts.ts";
import { pool, RetryLater, reportedTurn } from "../../agents/subagent.ts";
import { bindReviewer, grepTool, listFilesTool, readFileTool, unbindReviewer } from "../../agents/tools.ts";
import { commitValue } from "../../durable/util.ts";
import { git, isAncestor, showFile } from "../../git/workspace.ts";
import { buildSnapshot, loadSnapshot, search } from "../../index/embed.ts";
import { withTaskLimit } from "../../models/task-limit.ts";
import type { Finding } from "../../review/finding.ts";
import type { Prepared } from "../../review/pipeline.ts";
import { envInt, isSource, type Packed, packUnits } from "../../review/plan.ts";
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
type DesignOutcome = {
	status: "done" | "skipped" | "degraded" | "failed" | "disabled";
	markdown?: string;
	detail?: string;
	findings: Finding[];
	/** Per plan unit index: read, or the failure (after one retry). Absent when design didn't run. */
	unitReads?: Record<number, { done: true } | { failed: string }>;
};

export async function runDesignCheck(runtime: RT, p: Prepared, context: Context): Promise<DesignOutcome> {
	// the repo opted out of AI: no classifier, embedding or model calls
	if (!p.base.config.ai) return { status: "disabled", detail: "ai: false in repo config", findings: [] };
	const s = services();
	// the plan's source units (excluded and generated/lock/build files are never in one)
	const expected = p.plan.units.flatMap((u, k) => (u.source ? [k] : []));
	if (expected.length === 0) return { status: "skipped", detail: "no source files changed", findings: [] };
	const snapshotDir = join(s.config.paths.index, p.repo.replace("/", "__"));
	// huge generated/lock/excluded files stay out of the triage diff (they could overflow git's output buffer)
	const skipHuge = p.plan.bigNonCode.length ? ["--", ...p.plan.bigNonCode.map((f) => `:(exclude,literal)${f}`)] : [];
	// 1. triage on the PR diff (jev.py runs in the worktree: base...HEAD)
	const triage: { tier: string; structure?: number; reason?: string } =
		process.env.BB_JEV_IMPL === "py"
			? ((await jev(["triage-diff", "--base", p.mergeBase], p.worktree).catch((e: Error) => ({
					tier: "full",
					reason: e.message,
				}))) as { tier: string; structure?: number; reason?: string })
			: await new Jev(s.models, undefined, s.config.TYPESAFE_API_KEY).triage(
					await git(p.mirror, ["diff", "--stat", `${p.mergeBase}..${p.headSha}`, ...skipHuge]),
					await git(p.mirror, ["diff", "-U0", `${p.mergeBase}..${p.headSha}`, ...skipHuge]),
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
	// 3. design reviewer conversations over the plan's source units: consecutive units' source sections packed up to the
	// plan budget (a unit's sections are never split), so a thin slice of a big PR is one conversation, not one per unit
	const pick = await s.admission.pick("design");
	if ("unavailable" in pick) {
		if (pick.retryAt !== undefined) throw new RetryLater(pick.retryAt, pick.unavailable);
		return {
			status: "failed",
			detail: pick.unavailable,
			findings: [],
			unitReads: Object.fromEntries(expected.map((k) => [k, { failed: pick.unavailable }])),
		};
	}
	const model = pick.model;
	const thinking = pick.thinking;
	type Job = Packed;
	const jobs: Job[] = await packUnits(p, expected, isSource);
	if (jobs.length === 0) return { status: "skipped", detail: "no source changes to review", findings: [] };
	const jobName = (j: Job) =>
		j.names.length <= 3 ? j.names.join(" + ") : `${j.names.slice(0, 3).join(" + ")} + ${j.names.length - 3} more`;
	const persona = await fs.readFile(join(DIR, "persona.md"), "utf8");
	const principles = await fs.readFile(join(DIR, "principles.md"), "utf8");
	const instructions = `${persona}\n\n## Principles\n${principles}${codemodeEnabled() ? DESIGN_CODEMODE_HINT : ""}`;
	type Result = {
		job: number;
		name: string;
		result?: { report: string; findings: DesignFinding[] };
		error?: string;
		/** e.g. a semantic search failure inside this job's sweep */
		degraded?: string | null;
	};
	const results = new Map<number, Result>();
	const designJob = async (job: Job, i: number): Promise<void> => {
		results.set(i, await runJob(job, i));
	};
	await pool(jobs, envInt("BB_DESIGN_PARALLEL", 3), designJob);
	// a failed job gets one more try in this task (a fresh round: new conversation and request id)
	const retry = jobs.map((job, i) => ({ job, i })).filter(({ i }) => !results.get(i)?.result);
	if (retry.length) await pool(retry, envInt("BB_DESIGN_PARALLEL", 3), ({ job, i }) => designJob(job, i));
	async function runJob(job: Job, i: number): Promise<Result> {
		const name = jobName(job);
		const others = jobs
			.filter((_, j) => j !== i)
			.map(
				(o) =>
					`- ${jobName(o)}: ${o.paths.slice(0, 10).join(", ")}${o.paths.length > 10 ? `, … (${o.paths.length - 10} more)` : ""}`,
			)
			.join("\n");
		const scope =
			jobs.length > 1
				? `This change is large, so its design review is split into ${jobs.length} parts. Yours is part ${i + 1} (named in the block below). Review the structure of these files in depth; other reviewers cover the other parts, but do look across the boundary for duplication and misplaced responsibilities.\n\n${untrusted("area", name)}\n\nOther parts:\n${untrusted("other-areas", others)}\n\n`
				: "";
		const content = `${scope}Design review of this change (triage tier: ${triage.tier}${triage.tier === "light" ? ": run the Reuse lens only" : ""}).\nChanged source files (one per line):\n${untrusted("files", job.paths.join("\n"))}\n\n${untrusted("diff", job.text)}`;
		// four durable keys, all from a hash of what the conversation reads: the conversation, its result, failed rounds
		// and the request id. A rerun that built a different prompt never gets this answer
		const h = createHash("sha256")
			.update("design\0")
			.update(instructions)
			.update("\0")
			.update(content)
			.digest("hex")
			.slice(0, 16);
		const memoKey = `design:${h}`;
		const scratch = join(p.worktree, "..", `${p.worktree.split("/").pop()}.design-${h}`);
		toolDir(scratch);
		const done = (await runtime.memo(`${memoKey}:result`, context)) as Binding["result"] | undefined;
		if (done) return { job: i, name, result: done };
		// a turn that settled without a result must not be replayed: its requestId is idempotent, so a rerun would get the
		// old failure back forever. Each failed round gets a write-once marker and a fresh conversation and request id.
		const failedKey = (n: number) => `${memoKey}:failed:${n}`;
		let round = 0;
		while (await runtime.memo(failedKey(round), context)) round++;
		const settledFailure = () => runtime.memo(failedKey(round), true, context);
		const convKey = round ? `${memoKey}:conv:r${round}` : `${memoKey}:conv`;
		const requestId = `design:${h}${round ? `:r${round}` : ""}`;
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
							instructions,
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
			await withTaskLimit(runtime.taskId as number, "design", () =>
				s.admission.with(
					model.provider,
					() =>
						reportedTurn(runtime, model.provider, conversationId as number, requestId, context, async () => {
							const conv = await runtime.conversation(conversationId as ConversationId, context);
							const sub = await conv.submit({ type: "input", requestId, content }, context);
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
				return { job: i, name, error: "ended without submit_design" };
			}
			await runtime.memo(`${memoKey}:result`, binding.result, context);
			return { job: i, name, result: binding.result, degraded: binding.degraded };
		} catch (e) {
			if (runtime.signal.aborted || e instanceof RetryLater) throw e;
			await settledFailure();
			return { job: i, name, error: (e as Error).message.slice(0, 200) };
		} finally {
			designBindings.delete(conversationId as number);
			unbindReviewer(conversationId as number);
			await removeTree(scratch).catch(() => undefined);
		}
	}
	const all = jobs.map((_, i) => results.get(i)!).filter(Boolean);
	// coverage atoms: a finished job marks every unit it packed as read, a failed one marks them all as gaps
	const unitReads: Record<number, { done: true } | { failed: string }> = {};
	for (const r of all)
		for (const k of jobs[r.job]!.units) unitReads[k] = r.result ? { done: true } : { failed: r.error ?? "failed" };
	const ok = all.filter((r) => r.result);
	if (ok.length === 0)
		return {
			status: "failed",
			detail: all
				.map((r) => `${r.name}: ${r.error}`)
				.join("; ")
				.slice(0, 400),
			findings: [],
			unitReads,
		};
	// at most 7 findings across all jobs, each with its whole report section (never sliced mid-finding)
	const composed = composeDesign(
		ok.map((r) => ({ name: r.name, report: r.result!.report, findings: r.result!.findings })),
		{ multiArea: jobs.length > 1 },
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
		meta: jobs.length > 1 ? { area } : {},
	}));
	// failed jobs are coverage gaps (named from unitReads); notes here are quality notes only
	const notes = [...new Set([degraded, ...all.map((r) => r.degraded)].filter(Boolean))].join("; ");
	return {
		status: notes ? "degraded" : "done",
		...(composed.markdown ? { markdown: composed.markdown } : {}),
		...(notes ? { detail: notes } : {}),
		findings,
		unitReads,
	};
}
