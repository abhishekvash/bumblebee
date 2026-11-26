/**
 * Design check: triage → design reviewer subagent with design tools → ≤7 findings in the summary's Design
 * section (never inline, never blocking).
 *
 *   design_extract  → jev.py extract (symbols + literals of the changed files)
 *   design_search   → OpenAI-embedding index of the default branch, as it is at the PR's head (src/index/embed.ts
 *                     `snapshotAt`: files that differ re-chunked at head) + rg on literals
 *   design_screen   → Jev (jev.ts: pick-best + pair-screen, composite tiers)
 *
 * Without TYPESAFE_API_KEY triage returns "full" and screening is skipped; without an index the sweep is
 * "degraded" (rg-only) and says so.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool, type JsonObject } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { z } from "zod";
import { codemodeEnabled, REVIEWER_CODEMODE } from "../../agents/codemode.ts";
import { untrusted } from "../../agents/prompts.ts";
import { conversationUsage, ensureTaskConversation, pool, RetryLater, reportedTurn } from "../../agents/subagent.ts";
import { bindReviewer, grepTool, listFilesTool, readFileTool, unbindReviewer } from "../../agents/tools.ts";
import { errorMessage, isRecord } from "../../core/errors.ts";
import type { Finding } from "../../core/finding.ts";
import { must } from "../../core/must.ts";
import { carriedSubagent, remember } from "../../durable/carry.ts";
import type { AnyRuntime } from "../../durable/util.ts";
import { git, isAncestor, showFile } from "../../git/workspace.ts";
import { buildSnapshot, loadSnapshot, type SearchIndex, search, snapshotAt } from "../../index/embed.ts";
import { classifyFailure, IN_PROCESS_WAIT_MS, ProviderCooling } from "../../models/admission.ts";
import type { ModelRef, RoleSpec } from "../../models/index.ts";
import { withTaskLimit } from "../../models/task-limit.ts";
import { services } from "../../runtime.ts";
import { asTool, removeTree, toolDir, toolEnv } from "../../tooluser.ts";
import type { UnitReads } from "../coverage.ts";
import type { Prepared } from "../pipeline.ts";
import { isSource, type Packed, packUnits } from "../plan.ts";
import { type JobHandle, progressJob, progressPlan, progressWait } from "../progress.ts";
import { Jev } from "./jev.ts";
import { composeDesign, type DesignFinding } from "./report.ts";

const run = promisify(execFile);
/**
 * Extra tries of a design job that failed on a rate limit, each after the provider's cooldown (which backs off:
 * src/models/admission.ts `rateLimitBackoff`, about 10 minutes over all of them).
 */
const RATE_LIMIT_TRIES = 6;
const DIR = import.meta.dirname;
const JEV = join(DIR, "jev.py");

const HitSchema = z.object({
	file: z.string(),
	start: z.number(),
	end: z.number(),
	p: z.number(),
	via: z.string(),
	text: z.string(),
	/** The hit is in a file this PR changes: new code of the same change, not code it can reuse. */
	inPr: z.boolean().optional(),
});
const HitsMapSchema = z.record(z.string(), z.array(HitSchema));

const DesignFindingSchema = z.object({
	lens: z.string(),
	path: z.string(),
	line: z.number(),
	title: z.string(),
	principle: z.string(),
	refactoring: z.string(),
	cost: z.enum(["small", "medium", "large"]),
});
const DesignResultSchema = z.object({
	report: z.string(),
	findings: z.array(DesignFindingSchema),
});

async function jevExtract(files: readonly string[], cwd: string): Promise<unknown> {
	const cfg = services().config;
	const { stdout } = await run(...asTool("python3", ["-I", JEV, "extract", "--new", ...files, "--repo", cwd]), {
		cwd,
		maxBuffer: 64 << 20,
		timeout: 300_000,
		env: toolEnv({
			DESIGN_REVIEW_CACHE: cfg.paths.jevCache,
		}),
	});
	return JSON.parse(stdout) as unknown;
}

type Hit = z.infer<typeof HitSchema>;
type DesignResult = { report: string; findings: DesignFinding[] };
type Binding = {
	worktree: string;
	mirror: string;
	/**
	 * The similarity index as it is at the PR's head (src/index/embed.ts `snapshotAt`), built once per review; when that
	 * fails, the shared snapshot as it is, with why (the sweep is then degraded, and says so).
	 */
	index: () => Promise<{ index?: SearchIndex; degraded?: string }>;
	/** Files this PR changes (its hits are marked). */
	prPaths: ReadonlySet<string>;
	degraded: string | null;
	scratch: string;
	/** design_search results by query id, merged across calls (also persisted to scratch/hits.json). */
	hits: Map<string, Hit[]>;
	result?: DesignResult;
};
const designBindings = new Map<ConversationId, Binding>();

function requireDesignBinding(id: ConversationId): Binding {
	return must(designBindings.get(id), `no design binding for conversation ${id}`);
}

const extractTool = defineTool({
	name: "design_extract",
	description:
		"List exported/top-level symbols (with extents and first lines) and notable string literals in the given changed files.",
	parameters: obj({ files: arr(str()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = requireDesignBinding(api.conversationId);
		const out = await jevExtract(args.files, b.worktree).catch((e: unknown) => ({ error: errorMessage(e) }));
		return { output: [{ type: "text", text: JSON.stringify(out).slice(0, 40_000) }] };
	},
});

const searchTool = defineTool({
	name: "design_search",
	description:
		"Find existing code (the repository as it is at this PR's head) that does the same job; hits in files this PR changes are marked. Give one sentence per behaviour (what the code does), optionally the new symbol's file/start/end so self-hits are removed, and literals to grep. Returns top candidates per sentence with similarity; full text is saved for design_screen.",
	parameters: obj({
		queries: arr(obj({ id: str(), sentence: str(), file: opt(str()), start: opt(int()), end: opt(int()) })),
		literals: opt(arr(str())),
	}),
	replay: "safe",
	execute: async (args, api) => {
		const b = requireDesignBinding(api.conversationId);
		const result: Record<string, Hit[]> = {};
		let semanticError: string | undefined;
		const got = await b.index();
		const snap = got.index;
		if (got.degraded && !b.degraded?.includes(got.degraded))
			b.degraded = b.degraded ? `${b.degraded}; ${got.degraded}` : got.degraded;
		if (snap) {
			try {
				const hits = await search(
					snap,
					args.queries.map((q) => ({
						sentence: q.sentence,
						// the PR's own code is in the index now: a "./" prefix must not let the new symbol find itself
						self:
							q.file && q.start && q.end
								? { path: q.file.replace(/^(\.\/)+/, ""), start: q.start, end: q.end }
								: undefined,
					})),
					15,
					{ config: services().config.embed },
				);
				for (const [i, q] of args.queries.entries()) {
					const queryHits = hits[i] ?? [];
					// candidate text from the indexed revision the offsets belong to, not the PR checkout
					result[q.id] = await Promise.all(
						queryHits.map(async (h) => ({
							...h,
							...(b.prPaths.has(h.file) ? { inPr: true } : {}),
							via: "ck",
							text: await blobRange(b.mirror, h.sha, h.file, h.start, h.end).catch(() => ""),
						})),
					);
				}
			} catch (e) {
				semanticError = `semantic search failed: ${errorMessage(e).slice(0, 200)}`;
				b.degraded = b.degraded ? `${b.degraded}; ${semanticError}` : semanticError;
			}
		}
		const lit: string[] = [];
		for (const l of args.literals ?? []) {
			try {
				const { stdout } = await run(...asTool("rg", ["--no-config", "-n", "-F", "--max-count", "5", "-e", l, "."]), {
					cwd: b.worktree,
					maxBuffer: 8 << 20,
					timeout: 30_000,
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
				// the top five, plus the best three hits outside this PR when the PR's own code took every place
				[
					...hs.slice(0, 5),
					...(hs.slice(0, 5).every((h) => h.inPr)
						? hs
								.slice(5)
								.filter((h) => !h.inPr)
								.slice(0, 3)
						: []),
				].map((h) => `${h.file}:${h.start}-${h.end} (${h.p})${h.inPr ? " [changed in this PR]" : ""}`),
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
		const b = requireDesignBinding(api.conversationId);
		if (b.hits.size === 0) {
			const raw = await fs.readFile(join(b.scratch, "hits.json"), "utf8").catch(() => "{}");
			try {
				const parsed = HitsMapSchema.safeParse(JSON.parse(raw));
				if (parsed.success) for (const [id, hs] of Object.entries(parsed.data)) b.hits.set(id, hs);
			} catch {
				/* corrupt scratch hits.json: treat as empty */
			}
		}
		const hits = b.hits.get(args.id);
		if (!hits)
			return {
				output: [
					{ type: "text", text: JSON.stringify({ error: `unknown query id ${args.id}: run design_search first` }) },
				],
			};
		const out = await screenWithPort(b.worktree, args.newCode, hits).catch((e: unknown) => ({
			new_code: args.newCode,
			screened: false,
			reason: `jev unavailable: ${errorMessage(e).slice(0, 200)}`,
			ranked: hits.slice(0, 3).map((h) => ({ ...h, tier: "review" })),
		}));
		// the PR's own code is a candidate too: the tag says so after screening, where the ranking is read
		const tagged =
			isRecord(out) && Array.isArray(out.ranked)
				? {
						...out,
						ranked: out.ranked.map((r: unknown) =>
							isRecord(r) && typeof r.file === "string" && b.prPaths.has(r.file) ? { ...r, inPr: true } : r,
						),
					}
				: out;
		return { output: [{ type: "text", text: JSON.stringify(tagged).slice(0, 20_000) }] };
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
		const b = designBindings.get(api.conversationId);
		if (b) {
			b.result = { report: args.report, findings: args.findings.slice(0, 7) };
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
	const code = m?.[1] ? await readRange(root, m[1], Number(m[2]), Number(m[3])) : newCode;
	const s = services();
	return new Jev(s.models, undefined, s.config.TYPESAFE_API_KEY, s.config.models.typesafeModel).screen(code, hits);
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

export type DesignOutcome = {
	status: "done" | "skipped" | "degraded" | "failed" | "disabled";
	markdown?: string;
	detail?: string;
	findings: Finding[];
	/** Per plan unit index: read, or the failure (after one retry). Absent when design didn't run. */
	unitReads?: UnitReads;
	/** What this run's design conversations spent (none for results replayed or carried). */
	tokens?: number;
	usd?: number;
};

const TriageSchema = z.object({
	tier: z.enum(["skip", "light", "full"]),
	structure: z.number().optional(),
	new_abstraction: z.number().optional(),
	reason: z.string().optional(),
});

/**
 * `key`'s value: from this task's memo, else carried from the stopped review this one replaces (src/durable/carry.ts),
 * else `run()`. Whatever it is ends up in the memo and is handed on again if this review stops too.
 */
async function finished<T>(
	runtime: AnyRuntime,
	key: string,
	schema: z.ZodType<T>,
	context: Context,
	run: () => Promise<T>,
): Promise<T> {
	const memo = schema.safeParse(await runtime.memo(key, context));
	if (memo.success) return memo.data;
	const carried = schema.safeParse(carriedSubagent(runtime.taskId, key));
	const value = carried.success ? carried.data : await run();
	const json = JSON.parse(JSON.stringify(value)) as JsonObject;
	await runtime.memo(key, json, context);
	await remember(runtime, key, json, context);
	return value;
}

const KeptDesignSchema = DesignResultSchema.and(z.object({ degraded: z.string().nullish() }));

/** A design job's kept result: replayed from this task's memo, or carried (then kept here and handed on again). */
async function keptResult(
	runtime: AnyRuntime,
	key: string,
	context: Context,
): Promise<{ result: DesignResult; degraded: string | null; source: "replayed" | "carried" } | undefined> {
	const split = (v: z.infer<typeof KeptDesignSchema>) => {
		const { degraded, ...result } = v;
		return { result, degraded: degraded ?? null };
	};
	const memo = KeptDesignSchema.safeParse(await runtime.memo(`${key}:result`, context));
	if (memo.success) return { ...split(memo.data), source: "replayed" };
	const carried = KeptDesignSchema.safeParse(carriedSubagent(runtime.taskId, key));
	if (!carried.success) return undefined;
	await keepResult(runtime, key, carried.data, context);
	return { ...split(carried.data), source: "carried" };
}

async function keepResult(
	runtime: AnyRuntime,
	key: string,
	value: DesignResult & { degraded?: string | null | undefined },
	context: Context,
): Promise<void> {
	const json = JSON.parse(JSON.stringify(value)) as JsonObject;
	await runtime.memo(`${key}:result`, json, context);
	// a review that stops hands its finished jobs to the next one (src/durable/carry.ts)
	await remember(runtime, key, json, context);
}

export async function runDesignCheck(runtime: AnyRuntime, p: Prepared, context: Context): Promise<DesignOutcome> {
	// the repo opted out of AI: no classifier, embedding or model calls
	if (!p.base.config.ai) return { status: "disabled", detail: "ai: false in repo config", findings: [] };
	const s = services();
	// the plan's source units (excluded and generated/lock/build files are never in one)
	const expected = p.plan.units.flatMap((u, k) => (u.source ? [k] : []));
	if (expected.length === 0) return { status: "skipped", detail: "no source files changed", findings: [] };
	const snapshotDir = join(s.config.paths.index, p.repo.replace("/", "__"));
	// huge generated/lock/excluded files stay out of the triage diff (they could overflow git's output buffer)
	const skipHuge = p.plan.bigNonCode.length ? ["--", ...p.plan.bigNonCode.map((f) => `:(exclude,literal)${f}`)] : [];
	// 1. triage on the PR diff. Its tier is part of every job's prompt (so of the keys its results are kept under):
	// kept and carried like a job's result, so a rerun's triage can't flip the tier and lose the finished jobs
	const stat = await git(p.mirror, ["diff", "--stat", `${p.mergeBase}..${p.headSha}`, ...skipHuge]);
	const hunks = await git(p.mirror, ["diff", "-U0", `${p.mergeBase}..${p.headSha}`, ...skipHuge]);
	const triageKey = `design-triage:${createHash("sha256").update(stat).update("\0").update(hunks).digest("hex").slice(0, 16)}`;
	const triage = await finished(runtime, triageKey, TriageSchema, context, async () =>
		TriageSchema.parse(
			await new Jev(s.models, undefined, s.config.TYPESAFE_API_KEY, s.config.models.typesafeModel).triage(stat, hunks),
		),
	);
	if (triage.tier === "skip")
		return { status: "skipped", detail: `skipped by triage (structure ${triage.structure ?? "?"})`, findings: [] };
	// 2. ensure the shared index is of the current default branch (built lazily; incremental thanks to the vector cache);
	// each review then searches it as it is at its own head (`snapshotAt` below). `defaultSha` is the default branch's
	// tip for every PR. Never seed from a stacked PR's merge base: that commit is on
	// the parent PR's branch, and the forward-only rule would then refuse every later refresh.
	let degraded: string | null = null;
	const current = (await fs.readFile(join(snapshotDir, "current"), "utf8").catch(() => "")).trim();
	const want = p.defaultSha;
	// only move forward: a review of a PR on an older base must not roll the shared index back
	const target =
		want && want !== current && (!current || (await isAncestor(p.mirror, current, want).catch(() => false)))
			? want
			: undefined;
	if (target) {
		if (!s.config.embed.apiKey) degraded = current ? null : "OPENAI_API_KEY not set";
		else
			await buildSnapshot(p.mirror, target, snapshotDir, {
				cacheDir: join(s.config.paths.index, "cache"),
				config: s.config.embed,
				signal: runtime.signal,
				// re-checked under the build lock: another review may have moved the index past `target` meanwhile
				forwardOnly: (cur) => isAncestor(p.mirror, cur, target).catch(() => false),
			}).catch((e: unknown) => {
				if (runtime.signal.aborted) throw e;
				degraded = `index ${current ? "refresh" : "build"} failed: ${errorMessage(e).slice(0, 200)}`;
			});
	}
	// what the reviewers search: the shared index as it is at this PR's head (files that differ re-chunked at head), so a
	// stacked PR's earlier changes are found and code the PR deleted isn't; built once, on the first search
	let atHead: Promise<SearchIndex | undefined> | undefined;
	const index = async (): Promise<{ index?: SearchIndex; degraded?: string }> => {
		try {
			const got = await (atHead ??= snapshotAt(snapshotDir, p.mirror, p.headSha, {
				cacheDir: join(s.config.paths.index, "cache"),
				config: s.config.embed,
				signal: runtime.signal,
			}));
			return got ? { index: got } : {};
		} catch (e: unknown) {
			if (runtime.signal.aborted) throw e;
			// not kept (a 429 from the embeddings API passes): the next search tries again; this one searches the shared
			// snapshot as it is, which may hold code the PR changed or deleted
			atHead = undefined;
			const why = `index at the PR's head failed (${errorMessage(e).slice(0, 160)}); searched the default branch's`;
			const shared = await loadSnapshot(snapshotDir).catch(() => undefined);
			return shared ? { index: shared, degraded: why } : { degraded: why };
		}
	};
	const prPaths = new Set(p.changedPaths);
	// 3. design reviewer conversations over the plan's source units: consecutive units' source sections packed up to the
	// plan budget (a unit's sections are never split), so a thin slice of a big PR is one conversation, not one per unit
	/** Until the design provider is usable again: in process when that's soon, else the review waits for it. */
	const coolDown = async () => {
		const next = await s.admission.pick("design");
		if (!("unavailable" in next) || next.retryAt === undefined) return;
		const wait = next.retryAt - Date.now();
		if (wait > IN_PROCESS_WAIT_MS)
			throw new RetryLater(next.retryAt, next.unavailable, next.model ? { model: next.model } : {});
		const resume = progressWait(next.unavailable, next.retryAt);
		try {
			await sleep(Math.max(1000, wait), undefined, { signal: runtime.signal });
		} finally {
			resume();
		}
	};
	// the model is picked when a job first needs one (a stage whose jobs all come back finished doesn't wait for it),
	// sitting out a short cooldown like any other wait for it
	type Admitted = { model: ModelRef; thinking: RoleSpec["thinking"] } | { unavailable: string };
	let picked: Promise<Admitted> | undefined;
	const pickDesign = async (): Promise<Admitted> => {
		for (;;) {
			const pick = await s.admission.pick("design");
			if (!("unavailable" in pick)) return { model: pick.model, thinking: pick.thinking };
			if (pick.retryAt === undefined) return { unavailable: pick.unavailable };
			// throws RetryLater when the wait is longer than the review sits out
			await coolDown();
		}
	};
	const admit = () =>
		(picked ??= pickDesign().catch((e: unknown) => {
			picked = undefined;
			throw e;
		}));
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
		result?: DesignResult;
		error?: string;
		/** e.g. a semantic search failure inside this job's sweep */
		degraded?: string | null;
		/** Came back finished instead of running: from this task's own memo, or carried from a stopped review. */
		source?: "replayed" | "carried";
		/** It failed on a rate limit: worth another try once the provider's cooldown ends. */
		limited?: true;
		/** Spend of the conversation that ran here (live progress only). */
		usd?: number;
	};
	const results = new Map<number, Result>();
	/** What the design conversations that ran here spent, failed rounds included (the review's cost line). */
	const spent = { tokens: 0, usd: 0 };
	/** Add one conversation's spend to `spent`; its dollars, or undefined when its usage can't be read. */
	const spend = async (conversationId: ConversationId): Promise<number | undefined> => {
		const u = await conversationUsage(runtime, conversationId, context).catch(() => undefined);
		if (!u) return undefined;
		spent.tokens += u.tokens;
		spent.usd += u.usd;
		return u.usd;
	};
	const designJob = async (job: Job, i: number): Promise<void> => {
		const live = progressJob(`design-${i}`);
		let r = await runJob(job, i, live);
		// a rate limit (OpenAI's per-minute token cap, shared with OCR) clears in seconds: wait for the provider's
		// cooldown and try again, instead of spending the job's one retry on it
		for (let n = 0; r.limited && n < RATE_LIMIT_TRIES; n++) {
			live.waiting();
			await coolDown();
			r = await runJob(job, i, live);
		}
		if (!r.result) s.log.warn({ repo: p.repo, job: jobName(job), error: r.error }, "design job failed");
		live.settle(r.result ? "done" : "failed", {
			...(r.source ? { source: r.source } : {}),
			...(r.result ? { findings: r.result.findings.length } : {}),
			...(r.usd !== undefined ? { usd: r.usd } : {}),
		});
		results.set(i, r);
	};
	const parallel = s.config.pipeline.designParallel;
	progressPlan(jobs.length);
	await pool(jobs, parallel, designJob);
	// a failed job gets one more try in this task (a fresh round: new conversation and request id)
	// (one that already sat out its rate limits gets none: those tries were its retries)
	const retry = jobs
		.map((job, i) => ({ job, i }))
		.filter(({ i }) => !results.get(i)?.result && !results.get(i)?.limited);
	if (retry.length) await pool(retry, parallel, ({ job, i }) => designJob(job, i));
	async function runJob(job: Job, i: number, live: JobHandle): Promise<Result> {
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
		// finished already: in this task (a rerun of the phase), or by the stopped review this one replaces
		const kept = await keptResult(runtime, memoKey, context);
		if (kept)
			return {
				job: i,
				name,
				result: kept.result,
				degraded: kept.degraded,
				source: kept.source,
			};
		const admitted = await admit();
		if ("unavailable" in admitted) return { job: i, name, error: admitted.unavailable };
		const { model, thinking } = admitted;
		const scratch = join(p.worktree, "..", `${p.worktree.split("/").pop()}.design-${h}`);
		toolDir(scratch);
		// a turn that settled without a result must not be replayed: its requestId is idempotent, so a rerun would get the
		// old failure back forever. Each failed round gets a write-once marker and a fresh conversation and request id.
		const failedKey = (n: number) => `${memoKey}:failed:${n}`;
		let round = 0;
		while (await runtime.memo(failedKey(round), context)) round++;
		const settledFailure = () => runtime.memo(failedKey(round), true, context);
		const convKey = round ? `${memoKey}:conv:r${round}` : `${memoKey}:conv`;
		const requestId = `design:${h}${round ? `:r${round}` : ""}`;
		const conversationId = await ensureTaskConversation(
			runtime,
			convKey,
			{
				model,
				thinkingLevel: thinking,
				extensions: codemodeEnabled() ? [DesignTools, REVIEWER_CODEMODE] : [DesignTools],
				...(codemodeEnabled() ? { modelTools: DESIGN_MODEL_TOOLS } : {}),
				instructions,
				cwd: p.worktree,
				maxTurns: 40,
			},
			context,
		);
		const binding: Binding = {
			worktree: p.worktree,
			mirror: p.mirror,
			index,
			prPaths,
			degraded,
			scratch,
			hits: new Map(),
		};
		designBindings.set(conversationId, binding);
		bindReviewer(conversationId, p.worktree).onRead = live.activity;
		let turn: { status: string } | undefined;
		try {
			turn = await withTaskLimit(runtime.taskId, "design", () =>
				s.admission.with(
					model.provider,
					() => {
						live.running();
						return reportedTurn(runtime, model.provider, conversationId, requestId, context, async () => {
							const conv = await runtime.conversation(conversationId, context);
							if (!conv) throw new Error(`design conversation ${conversationId} missing`);
							const sub = await conv.submit({ type: "input", requestId, content }, context);
							return sub.wait(context);
						});
					},
					runtime.signal,
				),
			);
			// a rerun after a restart finds the request already answered: the submission was saved before it was acked
			if (!binding.result) {
				const loaded = await fs
					.readFile(join(scratch, "result.json"), "utf8")
					.then((t) => DesignResultSchema.safeParse(JSON.parse(t)))
					.catch(() => undefined);
				if (loaded?.success) binding.result = loaded.data;
			}
			if (!binding.result) {
				await spend(conversationId);
				await settledFailure();
				// the turn's own reason (a 429, a model error) says more than "no result"
				const raw: unknown = turn;
				const why =
					isRecord(raw) && raw.status !== "done"
						? `${typeof raw.reason === "string" ? raw.reason : String(raw.status)}${"detail" in raw ? ` ${JSON.stringify(raw.detail ?? "").slice(0, 300)}` : ""}`
						: "ended without submit_design";
				return {
					job: i,
					name,
					error: why.slice(0, 300),
					...(classifyFailure(why) === "rate_limit" ? { limited: true as const } : {}),
				};
			}
			await keepResult(runtime, memoKey, { ...binding.result, degraded: binding.degraded ?? null }, context);
			const usd = await spend(conversationId);
			return {
				job: i,
				name,
				result: binding.result,
				degraded: binding.degraded,
				...(usd !== undefined ? { usd } : {}),
			};
		} catch (e) {
			if (runtime.signal.aborted) throw e;
			// the circuit opened while this job queued for a slot: nothing ran (no round spent), wait it out and go again.
			// Checked before RetryLater, which ProviderCooling extends
			if (e instanceof ProviderCooling) return { job: i, name, error: errorMessage(e).slice(0, 300), limited: true };
			if (e instanceof RetryLater) throw e;
			await spend(conversationId);
			await settledFailure();
			const why = errorMessage(e);
			const limited = classifyFailure(why) === "rate_limit";
			return { job: i, name, error: why.slice(0, 300), ...(limited ? { limited: true as const } : {}) };
		} finally {
			designBindings.delete(conversationId);
			unbindReviewer(conversationId);
			await removeTree(scratch).catch(() => undefined);
		}
	}
	const all: Result[] = [];
	for (const i of jobs.keys()) {
		const res = results.get(i);
		if (res) all.push(res);
	}
	// coverage atoms: a finished job marks every unit it packed as read, a failed one marks them all as gaps
	const unitReads: Record<number, { done: true } | { failed: string }> = {};
	for (const r of all) {
		const job = must(jobs[r.job], `missing design job ${r.job}`);
		for (const k of job.units) unitReads[k] = r.result ? { done: true } : { failed: r.error ?? "failed" };
	}
	const ok = all.flatMap((r) => (r.result ? [{ name: r.name, result: r.result }] : []));
	if (ok.length === 0)
		return {
			status: "failed",
			detail: all
				.map((r) => `${r.name}: ${r.error}`)
				.join("; ")
				.slice(0, 400),
			findings: [],
			unitReads,
			...spent,
		};
	// at most 7 findings across all jobs, each with its whole report section (never sliced mid-finding)
	const composed = composeDesign(
		ok.map((r) => ({ name: r.name, report: r.result.report, findings: r.result.findings })),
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
		...spent,
	};
}
