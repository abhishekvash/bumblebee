/**
 * A review of a local branch, with nothing GitHub-related running: the same scanners, AI stages, gate, findings and
 * Merge Confidence as a PR review (src/review/stages.ts, src/review/assess.ts), printed instead of published.
 *
 *   const out = await reviewLocal({ repo: ".", base: "origin/main", ai: true });
 *
 * Everything else is in here: checking what's installed (src/local/preflight.ts), booting the services without a
 * GitHub App, fetching the branch into a mirror of its own (the working tree is never touched; only commits are
 * reviewed), running it as a durable task on in-memory storage (the AI stages need one), what to do when a model is
 * rate-limited (stop and say until when, or wait with `wait`), cleaning up on Ctrl-C, and the report.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { defineTask, type JsonObject, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { type Config, loadLocalConfig } from "../config/env.ts";
import { errorMessage } from "../core/errors.ts";
import { extLabel, RASTER_IMAGE } from "../core/files.ts";
import { fingerprint, type Finding, isDeterministic, SEVERITY_RANK } from "../core/finding.ts";
import { must } from "../core/must.ts";
import { deepRedact, redactSecrets } from "../core/redact.ts";
import { collect, merge, use } from "../durable/carry.ts";
import { openHarness } from "../durable/harness.ts";
import { clockTime, decideUnavailable, MAX_MODEL_RETRIES, RetryLater, waitOut } from "../durable/unavailable.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { git, Workspace } from "../git/workspace.ts";
import { log } from "../log.ts";
import { Admission } from "../models/admission.ts";
import { buildRoles, createBumblebeeModels } from "../models/index.ts";
import type { Placed } from "../review/aggregate.ts";
import { type Assessment, assess } from "../review/assess.ts";
import type { ConfidenceCoverage, ConfidenceResult, HumanReviewTrigger } from "../review/confidence.ts";
import { ocrMemoKey } from "../review/funnel.ts";
import type { GateResult } from "../review/gate.ts";
import type { OcrPreview } from "../review/ocr-review.ts";
import { localCommit, type Prepared, prepare, releaseLocal, scan, scratchFor } from "../review/pipeline.ts";
import { estimate, estimateSteps, planSettings, readableFiles } from "../review/plan.ts";
import { type ProgressSnapshot, type ProgressTimings, withProgress } from "../review/progress.ts";
import { sourceLabel } from "../review/render.ts";
import type { FunnelSummary } from "../review/render.ts";
import { runStages, type SizeKind, type StageMemo, storableStage } from "../review/stages.ts";
import { services, setServices } from "../runtime.ts";
import { scannerSettingsFor } from "../scanners/registry.ts";
import { type Problem, preflight } from "./preflight.ts";
import { type LocalRun, openRun } from "./run.ts";

export type LocalReviewOptions = {
	/** A path inside the repository. */
	repo: string;
	/** The branch (or ref) under review. Default: HEAD. */
	head?: string;
	/** What it's compared with, and where policy is read from. Default: origin's default branch, else main/master. */
	base?: string;
	/** Run the AI review (otherwise scanners, deterministic checks and the gate only). */
	ai: boolean;
	/** Review in full even above the size ceiling. */
	force?: boolean;
	/** Wait for a rate-limited model instead of stopping. */
	wait?: boolean;
	/** Progress for people (stderr). */
	onProgress?: (line: string) => void;
	/** Cancels the review like Ctrl-C (which it also listens for). */
	signal?: AbortSignal;
	/** Live progress of the AI stages (counts, what's being read, cost so far, ETA), as it changes. */
	onSnapshot?: (s: ProgressSnapshot) => void;
	/** Model providers to use instead of the configured ones (tests: a scripted provider, never a paid one). */
	models?: MutableModels;
};

export type LocalFinding = {
	fp: string;
	path: string;
	line: number;
	endLine: number;
	severity: Finding["severity"];
	title: string;
	body: string;
	source: string;
	blocking: boolean;
	verified: boolean;
	/** From a deterministic tool (a scanner, an ast-grep check): there's nothing to verify. */
	deterministic?: boolean;
	suggestion?: string;
};

export type LocalReport = {
	repo: string;
	head: { ref: string; sha: string };
	base: { ref: string; sha: string };
	mergeBase: string;
	files: number;
	/**
	 * What the changed files are, so the counts add up: read by OCR, then what OCR leaves out and why (images, deleted,
	 * an extension it doesn't read…). Absent when OCR didn't run.
	 */
	fileKinds?: { label: string; count: number }[];
	/** Changed code OCR doesn't read (an extension it doesn't support): the Opus hunter's to read, and what it read. */
	ocrSkipped?: { paths: string[]; hunterRead: string[] };
	plan: { units: number; lines: number; size: SizeKind; skipped: string[] };
	gate: GateResult;
	scans: { scanner: string; completion: string; security: boolean; findings: number; detail?: string }[];
	/**
	 * "Fix before merge": exactly the findings Merge Confidence counts (blocking ones are listed under the gate), so the
	 * list and the score can't disagree.
	 */
	fix: LocalFinding[];
	/** Shown (inline or in the summary on a PR) but not scored: lows, which Merge Confidence never counts. */
	alsoOpen?: LocalFinding[];
	/** Would be inline comments on a PR. */
	inline: LocalFinding[];
	/** New, visible, but not on a changed line: the summary on a PR. */
	summaryOnly: LocalFinding[];
	/** The funnel's lists (worth a look, minor, refuted…), when the AI review ran. */
	funnel: FunnelSummary | null;
	confidence: { band: number; headline: string; reason: string; counted: number };
	humanTriggers: HumanReviewTrigger[];
	aiCoverage: ConfidenceCoverage;
	ai: { status: string; detail?: string; models: string[]; tokens: number; usd: number };
	design?: { status: string; markdown?: string; detail?: string };
	/** What a stage that ran didn't read, and why (a failed design job, an OCR file it skipped…). */
	gaps: { stage: string; paths: string[]; reason: string }[];
	configErrors: string[];
	problems: Problem[];
	/** What the run measured about itself: where the time went, and the verifier's counts. */
	measured?: {
		timings?: ProgressTimings;
		verifier?: {
			claims: number;
			chunks: number;
			failedChunks: number;
			/** Chunks run again because too few answers cited what they read. */
			reruns: number;
			/** Verdicts the evidence rules turned into "unverified" (no checked quote from a connected file). */
			invalidRefutations: number;
			invalidConfirmations: number;
		};
	};
};

export type LocalOutcome =
	| { kind: "done"; report: LocalReport }
	/** A model is rate-limited (and `wait` was off, or the retries ran out). */
	| { kind: "unavailable"; note: string; retryAt?: number; gaveUp: boolean }
	/** Preflight found something that keeps the review from starting. */
	| { kind: "blocked"; problems: Problem[] }
	| { kind: "failed"; message: string }
	/** The base's `.bumblebee/config.yml` has `enabled: false`. */
	| { kind: "disabled" }
	| { kind: "cancelled" }
	/** The same review (repository, commits, options) is already running in another process. */
	| { kind: "running"; pid: number };

type LocalInput = {
	path: string;
	/** The commits under review, resolved once (a rerun after a wait reviews the same ones). */
	head: string;
	base: string;
	/** What the user named them, for the report. */
	headLabel: string;
	baseLabel: string;
	run: string;
	ai: boolean;
	force: boolean;
	wait: boolean;
	problems: Problem[];
};
type LocalResult =
	| { kind: "done"; report: LocalReport }
	| { kind: "disabled" }
	| { kind: "unavailable"; note: string; retryAt?: number; gaveUp: boolean };

/** In-process progress sink for the task (it runs in this process; the hook isn't durable state). */
let progress: (line: string) => void = () => undefined;
/** Open runs (src/local/run.ts) by run id, for their task's phase: its id, what a stopped run left, the lock. */
const runs = new Map<string, LocalRun>();
let snapshots: { sink: (s: ProgressSnapshot) => void; startedAt: number } | undefined;

export async function reviewLocal(o: LocalReviewOptions): Promise<LocalOutcome> {
	progress = o.onProgress ?? (() => undefined);
	snapshots = o.onSnapshot ? { sink: o.onSnapshot, startedAt: Date.now() } : undefined;
	const config = loadLocalConfig();
	for (const dir of [config.paths.mirrors, config.paths.worktrees, config.paths.index, config.paths.atlas])
		mkdirSync(dir, { recursive: true });
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });
	const models = o.models ?? (await createBumblebeeModels(config));
	const problems = await preflight(config, models, { ai: o.ai });
	if (problems.some((p) => p.level === "error")) return { kind: "blocked", problems };
	if (problems.length) progress(`${problems.length} setup warning(s): see "Setup" at the end of the report`);

	const top = (await git(o.repo, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) throw new Error(`${o.repo} is not inside a git repository`);
	const dirty = (await git(top, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "")).trim();
	if (dirty) progress("warning: uncommitted changes are not reviewed (only commits are)");
	const headLabel = o.head ?? "HEAD";
	const baseLabel = o.base ?? (await defaultBase(top));
	let head: string;
	let base: string;
	try {
		head = await localCommit(top, headLabel, "head");
		base = await localCommit(top, baseLabel, "base");
	} catch (e: unknown) {
		return { kind: "failed", message: errorMessage(e) };
	}

	// the same review running elsewhere would share this one's worktree: one at a time
	const opened = openRun(join(dirname(config.paths.db), "local-runs"), {
		// one review whichever path (a symlink, /tmp vs /private/tmp) it was started from
		path: realpathSync(top),
		head,
		base,
		ai: o.ai,
		force: !!o.force,
		settings: reviewSettings(config),
	});
	if ("busy" in opened) return { kind: "running", pid: opened.busy.pid };
	const run = opened;
	runs.set(run.id, run);
	try {
		return await reviewRun(o, config, models, problems, { top, head, base, headLabel, baseLabel, run });
	} finally {
		run.close();
		runs.delete(run.id);
	}
}

async function reviewRun(
	o: LocalReviewOptions,
	config: Config,
	models: MutableModels,
	problems: Problem[],
	r: { top: string; head: string; base: string; headLabel: string; baseLabel: string; run: LocalRun },
): Promise<LocalOutcome> {
	const { top, head, base, headLabel, baseLabel, run } = r;
	boot(config, models);
	const harness = await openHarness(new MemoryStorage(), models, { tasks: [LocalReviewTask] });
	harness.resume();
	const input: LocalInput = {
		path: top,
		head,
		base,
		headLabel,
		baseLabel,
		run: run.id,
		ai: o.ai,
		force: !!o.force,
		wait: !!o.wait,
		problems,
	};
	const id = await harness.commit(async (tx: Tx) => {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		return tx.createTask(LocalReviewTask, input, { ownership: { kind: "conversation" }, conversationId: conv.id });
	}, ctx);
	let cancelled = false;
	const onInt = () => {
		cancelled = true;
		progress("cancelling…");
		void harness.abortTask(id, ctx).catch(() => undefined);
	};
	process.once("SIGINT", onInt);
	o.signal?.addEventListener("abort", onInt, { once: true });
	try {
		const settled = await harness.waitForTask(id, ctx);
		const outcome = settled.state.outcome;
		if (cancelled || outcome?.status === "aborted") return { kind: "cancelled" };
		if (outcome?.status === "completed") return outcome.result;
		const err = outcome && "error" in outcome ? (outcome.error as { message?: unknown }) : undefined;
		return { kind: "failed", message: typeof err?.message === "string" ? err.message : (outcome?.status ?? "unknown") };
	} finally {
		process.removeListener("SIGINT", onInt);
		o.signal?.removeEventListener("abort", onInt);
		await harness.close(ctx).catch(() => undefined);
		// whatever happened (done, failed, stopped for a model, Ctrl-C mid-wait): the run's worktree and refs go
		await releaseLocal(services().workspace, sourceOf(input), head);
	}
}

const sourceOf = (i: LocalInput) => ({ kind: "local" as const, path: i.path, head: i.head, base: i.base, run: i.run });

/**
 * What else decides a review's output besides the commits and flags: the models, modes and pipeline settings. A
 * stopped run's work is only picked up under the same ones (another OCR model's result is not this review's).
 */
function reviewSettings(config: Config): string {
	const { models, pipeline } = config;
	// the pipeline settings too (unit planning decides what a stored stage covers); the OCR key only as on/off
	const { ocrApiKey, ...rest } = pipeline;
	return JSON.stringify({ models, pipeline: { ...rest, ocrApiKey: !!ocrApiKey } });
}

/** origin's default branch (`origin/main`), else a local main or master. */
async function defaultBase(top: string): Promise<string> {
	const remote = (await git(top, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""))
		.trim()
		.replace(/^refs\/remotes\//, "");
	if (remote) return remote;
	for (const b of ["main", "master"])
		if ((await git(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).catch(() => "")).trim()) return b;
	throw new Error("can't tell the base branch: pass --base <ref>");
}

/** The services a review needs, without a GitHub App: anything that reaches for GitHub fails loudly. */
function boot(config: Config, models: MutableModels): void {
	const roles = buildRoles(config.models);
	setServices({
		config,
		log,
		models,
		roles,
		admission: new Admission(models, {
			roles,
			disabledProviders: config.models.disabledProviders,
			...(config.models.opusSlots ? { opusSlots: config.models.opusSlots } : {}),
		}),
		workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
		scanners: scannerSettingsFor(config),
		github: () => {
			throw new Error("a local review has no GitHub access");
		},
		botLogin: config.BB_BOT_LOGIN,
		settings: { maxReviews: 1, paused: false, debounceMs: 0 },
	});
}

/**
 * Stage outputs memoized in the task (a phase rerun after a wait doesn't pay for finished stages twice), or carried
 * from an earlier run of the same review.
 */
function memoFor(runtime: AnyRuntime, context: Context, carried?: Readonly<Record<string, string>>): StageMemo {
	return async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		const key = `stage:${name}`;
		const prev = await runtime.memo<JsonObject>(key, context);
		if (prev && "done" in prev) return prev.done as T;
		const was = carried?.[name];
		const kept = was ? (JSON.parse(was) as { done?: T }) : undefined;
		const out = kept && "done" in kept && kept.done !== undefined ? kept.done : await run();
		if (storableStage(out)) await runtime.memo(key, JSON.parse(JSON.stringify({ done: out })) as JsonObject, context);
		return out;
	};
}

/** Hand what this run finished to the next run of the same review (best effort: a failure just doesn't). */
async function keepCarry(runtime: AnyRuntime, run: LocalRun, p: Prepared, context: Context): Promise<void> {
	try {
		const c = await collect(
			runtime,
			{
				stageOutput: async (name) => {
					const v = await runtime.memo<JsonObject>(`stage:${name}`, context);
					return v ? JSON.stringify(v) : undefined;
				},
				ocrKey: ocrMemoKey(p),
			},
			context,
		);
		run.keep(merge(run.carried, c));
	} catch (e: unknown) {
		log.warn({ err: errorMessage(e) }, "local review: couldn't keep the finished work");
	}
}

/** How many times this run already waited for a model (write-once memo markers). */
async function waitsSoFar(runtime: AnyRuntime, context: Context): Promise<number> {
	let n = 0;
	while (await runtime.memo<boolean>(`wait:${n}`, context)) n++;
	return n;
}

/**
 * bb.localReview: one phase (prepare → scan → AI stages → verdict). A rate-limited model ends it with a note, or
 * (with `wait`) sleeps until the model is back and reruns the phase; finished stages come back from their memos.
 */
export const LocalReviewTask = defineTask<LocalInput, { phase: "review" }, LocalResult>({
	name: "bb.localReview",
	version: 1,
	initial: () => ({ phase: "review" }),
	phases: {
		review: async (task, runtime, context) => {
			const s = services();
			const i = task.input;
			const waits = await waitsSoFar(runtime, context);
			// what an earlier run of this same review finished before it stopped (src/local/run.ts)
			const run = must(runs.get(i.run), "local review run not open");
			const carried = run.carried;
			let started: Prepared | undefined;
			try {
				progress(`fetching ${i.headLabel} and ${i.baseLabel}…`);
				const prepared = await prepare({
					source: sourceOf(i),
					lastReviewedSha: null,
					full: true,
					workspace: s.workspace,
					atlasDir: s.config.paths.atlas,
					planSettings: planSettings(s.config.pipeline),
				});
				started = prepared;
				// the base turned Bumblebee off for this repository: as on GitHub, nothing runs
				if (!prepared.base.config.enabled) {
					run.finish();
					const disabled: LocalResult = { kind: "disabled" };
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: disabled } }),
						context,
					);
					return;
				}
				progress(
					`reviewing ${prepared.changedPaths.length} file(s), ${prepared.plan.units.length} unit(s) (${i.baseLabel}…${i.headLabel} @ ${prepared.headSha.slice(0, 7)})`,
				);
				progress("running scanners…");
				const scans = await scan(prepared, s.scanners, scratchFor(prepared.worktree, "scan"), runtime.signal);
				const aiOn = i.ai && prepared.base.config.ai;
				// on the slots this review really has (BB_OPUS_SLOTS; a forced oversized review takes one), not the plan's two;
				// code units only (an aux unit is a focused check's, not the hunter's)
				const slots = prepared.plan.size === "tooLarge" && i.force ? 1 : services().admission.width("hunt");
				const codeUnits = prepared.plan.units.filter((u) => !u.aux).length;
				const files = readableFiles(prepared.plan.units);
				if (aiOn) {
					const e = estimate(codeUnits, files, slots);
					// a dollar figure only when the calls are billed (an API key): a subscription's calls cost nothing each
					const billed = services().admission.billed("hunt");
					progress(
						`AI review: ~${e.low}–${e.high} min, ~${e.opus} Opus calls${billed ? ` (~$${e.usd} on the API key)` : ""}…`,
					);
				}
				const title = await commitTitle(prepared);
				const stages = () =>
					runStages(
						runtime,
						{
							prepared,
							scans,
							pr: { title, body: "" },
							aiOn,
							aiOffReason: i.ai ? "AI review disabled in repo config" : "AI review not requested (--no-ai)",
							forced: i.force,
							memo: memoFor(runtime, context, carried?.stages),
							acceptPartialOcr: waits >= MAX_MODEL_RETRIES,
						},
						context,
					);
				if (carried && aiOn && waits === 0)
					progress(
						`picking up where the last run of this review stopped (${Object.keys(carried.subagents).length + (carried.ocr ? 1 : 0)} finished job(s))…`,
					);
				const live = snapshots;
				// tracked whenever the AI runs, watched or not: the report says where the time went
				let timings: ProgressTimings | undefined;
				const r = aiOn
					? await withProgress(
							{
								sink: live?.sink ?? (() => undefined),
								...(live ? { startedAt: live.startedAt } : { tickMs: 0 }),
								estimate: estimateSteps(codeUnits, files, slots),
								onTimings: (t) => {
									timings = t;
								},
							},
							() => use(runtime.taskId, carried, stages),
						)
					: await use(runtime.taskId, carried, stages);
				const verified = r.funnel.verify;
				const a = assess({
					prepared,
					scans,
					ai: r.ai,
					checks: r.checks,
					design: r.design,
					funnel: r.funnel,
					coverage: r.coverage,
					aiCoverage: r.aiCoverage,
					ledger: {},
				});
				const v = await a.settle();
				const report: LocalReport = {
					repo: prepared.repo,
					head: { ref: i.headLabel, sha: prepared.headSha },
					base: { ref: i.baseLabel, sha: prepared.baseSha },
					mergeBase: prepared.mergeBase,
					files: prepared.changedPaths.length,
					...(r.ocrPreview ? { fileKinds: fileKinds(prepared.changedPaths, r.ocrPreview) } : {}),
					...(r.ocrPreview ? { ocrSkipped: ocrSkipped(prepared, r.ocrPreview, r.coverage.reread["ai:hunt"]) } : {}),
					plan: {
						units: prepared.plan.units.length,
						lines: prepared.plan.totalLines,
						size: r.size,
						skipped: [...prepared.plan.skipped, ...prepared.plan.excluded],
					},
					gate: a.gate,
					scans: scans.map((x) => ({
						scanner: x.scanner,
						completion: x.completion,
						security: x.security,
						findings: x.findings.length,
						...(x.detail ? { detail: redactSecrets(x.detail).slice(0, 300) } : {}),
					})),
					fix: fixList(a, v.confidence),
					alsoOpen: alsoOpen(a, v.confidence),
					inline: a.agg.inline.flatMap((g) => g.members.map(localFinding)),
					summaryOnly: a.agg.summaryOnly.map(localFinding),
					funnel: v.funnel,
					confidence: {
						band: v.confidence.band,
						headline: v.confidence.headline,
						reason: v.confidence.reason,
						counted: v.confidence.counted.length,
					},
					humanTriggers: v.humanTriggers,
					aiCoverage: r.aiCoverage,
					ai: {
						status: r.ai.status,
						...(r.ai.detail ? { detail: r.ai.detail } : {}),
						models: r.ai.models,
						tokens: r.ai.tokens + (r.checks.tokens ?? 0),
						usd: r.ai.usd + (r.checks.usd ?? 0),
					},
					design: {
						// a design review some of whose jobs failed read only part of the source: not "done"
						status:
							(r.design.status === "done" || r.design.status === "degraded") &&
							r.coverage.gaps.some((g) => g.stage === "design review")
								? "partial"
								: r.design.status,
						...(r.design.markdown ? { markdown: r.design.markdown } : {}),
						...(r.design.detail ? { detail: r.design.detail } : {}),
					},
					gaps: r.coverage.gaps.map((g) => ({ stage: g.stage, paths: [...g.paths], reason: g.reason })),
					configErrors: prepared.base.configErrors,
					problems: i.problems,
					...(timings || verified
						? {
								measured: {
									...(timings ? { timings } : {}),
									...(verified
										? {
												verifier: {
													claims: verified.candidates,
													chunks: verified.chunks,
													failedChunks: verified.failedChunks,
													reruns: verified.reruns,
													invalidRefutations: verified.invalidRefutations,
													invalidConfirmations: verified.invalidConfirmations ?? 0,
												},
											}
										: {}),
								},
							}
						: {}),
				};
				// a plain JSON value (it's the task's stored result), with anything credential-shaped redacted: model
				// output and quotes can repeat a secret from the diff
				const result = deepRedact(JSON.parse(JSON.stringify({ kind: "done", report }))) as LocalResult;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				run.finish();
			} catch (e: unknown) {
				// a run that ends here (cancelled, failed, stopped for a model) keeps what it finished for the next one;
				// one that waits for a model reruns this phase and gets it back from its own memos
				const keep = () => (started ? keepCarry(runtime, run, started, context) : Promise.resolve());
				if (runtime.signal.aborted) {
					await keep();
					throw e;
				}
				if (!(e instanceof RetryLater)) {
					await keep();
					// an ordinary failure ends the task with its message (the CLI prints it), not as a durable fault
					const message = redactSecrets(errorMessage(e)).slice(0, 2000);
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
						context,
					);
					return;
				}
				const d = decideUnavailable(e, { policy: i.wait ? "wait" : "fail", retries: waits, timeZone: "local" });
				if (d.kind === "wait") {
					// a Ctrl-C during the wait ends the run with no phase running: keep the finished work now
					await keep();
					progress(`${d.note}; waiting (until ${clockTime(d.until, { timeZone: "local" })}, Ctrl-C to stop)…`);
					await runtime.memo(`wait:${waits}`, true, context);
					return waitOut(runtime, e, "review", { local: true }, context, d.until);
				}
				await keep();
				const result: LocalResult =
					d.kind === "fail"
						? { kind: "unavailable", note: d.note, retryAt: d.retryAt, gaveUp: false }
						: { kind: "unavailable", note: d.note, gaveUp: true };
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
			}
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", reason: "cancelled" } }), context),
});

/** The newest commit's subject stands in for a PR title (the reviewers read it as the author's stated intent). */
async function commitTitle(p: Prepared): Promise<string> {
	return (await git(p.mirror, ["log", "-1", "--format=%s", p.headSha]).catch(() => "")).trim();
}

/** The changed files by what OCR does with them: read, or left out (and why), most common first. */
export function fileKinds(paths: readonly string[], preview: OcrPreview): { label: string; count: number }[] {
	const counts = new Map<string, number>();
	const add = (label: string) => counts.set(label, (counts.get(label) ?? 0) + 1);
	for (const p of paths) {
		const f = preview[p];
		if (!f) add("other");
		else if (f.willReview) add("read by OCR");
		else if (f.reason === "deleted") add("deleted");
		else if (RASTER_IMAGE.test(p)) add("images");
		else if (f.reason === "binary") add("binary");
		else if (f.reason === "unsupported_ext") add(extLabel(p));
		else if (f.reason === "user_exclude") add("excluded by config");
		else add(f.reason?.replace(/_/g, " ") ?? "not read by OCR");
	}
	const ocr = counts.get("read by OCR");
	counts.delete("read by OCR");
	return [
		...(ocr ? [{ label: "read by OCR", count: ocr }] : []),
		...[...counts].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })),
	];
}

/** Changed code (in a plan unit) with an extension OCR doesn't read, and which of it the hunter read. */
function ocrSkipped(p: Prepared, preview: OcrPreview, hunted: readonly string[] | undefined) {
	const code = new Set(p.plan.units.filter((u) => !u.aux).flatMap((u) => u.paths));
	const paths = Object.entries(preview)
		.filter(([path, f]) => !f.willReview && f.reason === "unsupported_ext" && code.has(path))
		.map(([path]) => path);
	const read = new Set(hunted ?? []);
	return { paths, hunterRead: paths.filter((x) => read.has(x)) };
}

/** What Merge Confidence counts, most severe first, without the gate's blocking findings (listed on their own). */
function fixList(a: Assessment, c: ConfidenceResult): LocalFinding[] {
	const counted = new Set(c.counted.filter((x) => x.weight > 0).map((x) => x.fp));
	const blocking = new Set(a.gate.blocking.map((b) => b.fp));
	return a.agg.all
		.filter((p) => counted.has(p.fp) && !blocking.has(p.fp))
		.sort(
			(x, y) =>
				SEVERITY_RANK[y.finding.severity] - SEVERITY_RANK[x.finding.severity] ||
				Number(x.finding.meta?.rank ?? 999) - Number(y.finding.meta?.rank ?? 999) ||
				x.finding.path.localeCompare(y.finding.path) ||
				x.finding.startLine - y.finding.startLine,
		)
		.map(localFinding);
}

/** Findings placed to be shown (inline or in the summary) that Merge Confidence doesn't count: lows. */
function alsoOpen(a: Assessment, c: ConfidenceResult): LocalFinding[] {
	const counted = new Set(c.counted.map((x) => x.fp));
	const blocking = new Set(a.gate.blocking.map((b) => b.fp));
	return [...a.agg.inline.flatMap((g) => g.members), ...a.agg.summaryOnly]
		.filter((p) => !counted.has(p.fp) && !blocking.has(p.fp))
		.map(localFinding);
}

function localFinding(x: Placed): LocalFinding {
	const f = x.finding;
	return {
		fp: x.fp || fingerprint(f),
		path: f.path,
		line: f.startLine,
		endLine: f.endLine,
		severity: f.severity,
		title: f.title,
		body: f.body,
		source: sourceLabel(f),
		blocking: !!f.blocking,
		verified: f.meta?.verify === "confirmed",
		...(isDeterministic(f) ? { deterministic: true } : {}),
		...(f.suggestion ? { suggestion: f.suggestion } : {}),
	};
}
