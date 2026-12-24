/**
 * A review of a local branch (or working tree), with nothing GitHub-related running: the same scanners, AI stages,
 * gate, findings and Merge Confidence as a PR review (src/review/stages.ts, src/review/assess.ts), printed or
 * explored in the TUI instead of published.
 *
 *   const out = await reviewLocal({ repo: ".", base: "origin/main", ai: true });
 *
 * Callers cancel via `o.signal` (CLI wires SIGINT/SIGTERM/SIGHUP; TUI wires raw-mode Ctrl-C/cancel). Working-tree
 * scopes (`working-tree`, `uncommitted-only`) snapshot the working tree ONCE before `openRun()` into Bumblebee's
 * bare mirror (zero writes to the target repo) so rate-limit `--wait` reruns review the exact same snapshot.
 */
import { mkdirSync, realpathSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { defineTask, type JsonObject, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import { type Config, loadLocalConfig } from "../config/env.ts";
import { loadBaseConfig } from "../config/repo-config.ts";
import { errorMessage } from "../core/errors.ts";
import { fingerprint, type Finding, isDeterministic, SEVERITY_RANK } from "../core/finding.ts";
import type { LedgerEntry } from "../core/ledger.ts";
import { must } from "../core/must.ts";
import { deepRedact, redactSecrets } from "../core/redact.ts";
import { collect, merge, use } from "../durable/carry.ts";
import { openHarness } from "../durable/harness.ts";
import { clockTime, decideUnavailable, RetryLater, waitOut } from "../durable/unavailable.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { git, isLinearHistory, Workspace } from "../git/workspace.ts";
import { poolCapsFromConfig } from "../harnesses/config.ts";
import { createHarnessRuntime } from "../harnesses/registry.ts";
import type { HarnessRunner } from "../harnesses/runner.ts";
import type { HarnessAdapter, HarnessesConfig, HarnessKind } from "../harnesses/types.ts";
import { DailyCallBudget } from "../index/embed.ts";
import { log } from "../log.ts";
import type { Admission } from "../models/admission.ts";
import { createBumblebeeModels } from "../models/index.ts";
import type { Placed } from "../review/aggregate.ts";
import { type Assessment, assess, type Verdict } from "../review/assess.ts";
import type { ConfidenceResult } from "../review/confidence.ts";
import { classifyFunnelFindings } from "../review/funnel.ts";
import {
	changedPathsOf,
	localCommit,
	localRepoId,
	type Prepared,
	prepare,
	releaseLocal,
	scan,
	scratchFor,
	snapshotLocalWorkingTree,
} from "../review/pipeline.ts";
import { estimate, estimateSteps, planSettings, readableFiles } from "../review/plan.ts";
import {
	progressJob,
	type ProgressSnapshot,
	type ProgressTimings,
	progressWait,
	withProgress,
} from "../review/progress.ts";
import { recheckPreparedLedger } from "../review/recheck.ts";
import { sourceLabel } from "../review/render.ts";
import { makeSemanticGrouper } from "../review/semantic-group.ts";
import { runStages, type StageMemo, storableStage } from "../review/stages.ts";
import { services, setServices } from "../runtime.ts";
import { scannerSettingsFor } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import {
	isRealBranch,
	latestTriagedEntry,
	listRepoReviews,
	loadReview,
	loadReviewCheckpoint,
	type LocalReviewCheckpoint,
	saveReviewReport,
} from "./history.ts";
import { type Problem, preflight, refreshLocalOsvDb } from "./preflight.ts";
import { captureFindingContexts, defaultBase, findDefaultBase } from "./repo.ts";
import { type LocalRun, openRun } from "./run.ts";
import { collectReportFindings, resolvePriorMatches } from "./triage.ts";
import type {
	LocalFinding,
	LocalFindingContext,
	LocalHistorySource,
	LocalOutcome,
	LocalReport,
	LocalReviewScope,
	ScanProgressEvent,
} from "./types.ts";

export type {
	LocalFinding,
	LocalFindingContext,
	LocalHistorySource,
	LocalOutcome,
	LocalReport,
	LocalReviewScope,
	ScanProgressEvent,
};

export type LocalReviewOptions = {
	/** A path inside the repository. */
	repo: string;
	/** The branch (or ref) under review. Default: HEAD. Rejected when !== "HEAD" with WIP scopes. */
	head?: string;
	/** What it's compared with, and where policy is read from. Default: origin's default branch, else main/master. */
	base?: string;
	/** Review scope: committed branch (default), branch + working tree (`base..WIP`), or uncommitted only (`HEAD..WIP`). */
	scope?: LocalReviewScope;
	/** Include guarded untracked files when `scope !== "committed"` (default: true). */
	includeUntracked?: boolean;
	/** Run the AI review (otherwise scanners, deterministic checks and the gate only). */
	ai: boolean;
	/** Run holistic Design Review when AI is enabled (default: true; false for fast inner `--agent --no-design` loops). */
	design?: boolean;
	/** Review in full even above the size ceiling. */
	force?: boolean;
	/** Skip incremental delta mode and re-review the entire `base..head` diff from scratch. */
	full?: boolean;
	/** Wait for a rate-limited model instead of stopping. */
	wait?: boolean;
	/** Persist completed non-empty reports into `config.paths.localHistory` under this source tag. */
	historySource?: LocalHistorySource;
	/** Progress for people (stderr or TUI). */
	onProgress?: (line: string) => void;
	/** Deterministic scanner lifecycle events (fires even when `--no-ai` skips `withProgress`). */
	onScanProgress?: (ev: ScanProgressEvent) => void;
	/** Cancels the review cleanly (preserving carried work). */
	signal?: AbortSignal;
	/** Live progress of the AI stages (counts, what's being read, cost so far, ETA), as it changes. */
	onSnapshot?: (s: ProgressSnapshot) => void;
	/** Model providers to use instead of the configured ones (tests: a scripted provider, never a paid one). */
	models?: MutableModels;
	/** Optional harness adapters override (tests: scripted adapters without spawning real CLIs). */
	adapters?: Partial<Record<HarnessKind, HarnessAdapter>>;
	/** Optional harnesses config override (defaults to `harnesses.yml`). */
	harnessesConfig?: HarnessesConfig;
};

type LocalInput = {
	path: string;
	/** The commits under review, resolved once (a rerun after a wait reviews the same ones). */
	head: string;
	base: string;
	/** Real `HEAD` commit when `head` is a synthetic WIP snapshot (for `commitTitle` and carry metadata). */
	parentHead?: string;
	/** True when `head` is a pre-snapshotted WIP commit already stored in Bumblebee's bare mirror. */
	headInMirror: boolean;
	/** Separate trusted policy base commit/ref when `scope === "uncommitted-only"`. */
	policyBase?: string;
	policyBaseRef?: string;
	/** Actual git branch name when reviewed (for cross-iteration branch matching). */
	branch: string;
	/** What the user named them, for the report. */
	headLabel: string;
	baseLabel: string;
	scope: LocalReviewScope;
	run: string;
	ai: boolean;
	design: boolean;
	force: boolean;
	full: boolean;
	wait: boolean;
	settingsDigest: string;
	problems: Problem[];
	skippedUntracked: string[];
	includedUntracked: string[];
	policyWarning?: string;
};

type LocalResult =
	| { kind: "done"; report: LocalReport; checkpoint: LocalReviewCheckpoint }
	| { kind: "disabled" }
	| { kind: "unavailable"; note: string; retryAt?: number; gaveUp: boolean };

type LocalPriorState = {
	readonly reviewId: string;
	readonly sha: string;
	readonly deltaLineage?: { readonly from: string; readonly to: string };
	readonly ledger: Readonly<Record<string, LedgerEntry>>;
	readonly unreadPaths: readonly string[];
	readonly findingsByFp: ReadonlyMap<string, LocalFinding>;
	readonly worthFindings: readonly LocalFinding[];
	readonly alsoOpen: readonly LocalFinding[];
	readonly droppedFps: ReadonlySet<string>;
};

type ActiveRunCtx = {
	run: LocalRun;
	progress: (line: string) => void;
	scanProgress?: (ev: ScanProgressEvent) => void;
	snapshots?: { sink: (s: ProgressSnapshot) => void; startedAt: number };
	prior?: LocalPriorState;
};

/** Per-run handles & callbacks keyed by run id, always cleared in `finally` (never leaked between TUI reviews). */
const activeRuns = new Map<string, ActiveRunCtx>();
/** Process-scoped Gemini daily call budget shared across multiple TUI reviews in one process. */
let sharedGeminiBudget: { limit: number; budget: DailyCallBudget } | undefined;

function geminiBudgetFor(limit: number): DailyCallBudget {
	if (!sharedGeminiBudget || sharedGeminiBudget.limit !== limit) {
		sharedGeminiBudget = { limit, budget: new DailyCallBudget(limit) };
	}
	return sharedGeminiBudget.budget;
}

export async function reviewLocal(o: LocalReviewOptions): Promise<LocalOutcome> {
	const emit = o.onProgress ?? (() => undefined);
	if (o.signal?.aborted) return { kind: "cancelled" };

	const scope: LocalReviewScope = o.scope ?? "committed";
	if (scope !== "committed" && o.head && o.head !== "HEAD") {
		return { kind: "failed", message: "--head cannot be combined with --working-tree or --only-uncommitted" };
	}

	const config = loadLocalConfig();
	for (const dir of [config.paths.mirrors, config.paths.worktrees, config.paths.index, config.paths.atlas])
		mkdirSync(dir, { recursive: true });
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });

	const models = o.models ?? (await createBumblebeeModels(config));
	if (o.signal?.aborted) return { kind: "cancelled" };

	const { harnessesConfig, admission, harnesses } = createHarnessRuntime({
		config,
		...(o.harnessesConfig ? { harnessesConfig: o.harnessesConfig } : {}),
		models: () => models,
		...(o.adapters ? { adapters: o.adapters } : {}),
		observer: { job: progressJob, wait: progressWait },
		logger: log,
	});
	const problems = await preflight(config, harnesses, { ai: o.ai });
	if (o.signal?.aborted) return { kind: "cancelled" };
	if (problems.some((p) => p.level === "error")) return { kind: "blocked", problems };
	if (problems.length) emit(`${problems.length} setup warning(s): see "Setup" at the end of the report`);

	const top = (await git(o.repo, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) return { kind: "failed", message: `${o.repo} is not inside a git repository` };
	const realTop = realpathSync(top);
	if (o.signal?.aborted) return { kind: "cancelled" };

	const headLabel = o.head ?? (scope === "committed" ? "HEAD" : "WIP");
	let baseLabel: string;
	let base: string;
	let parentHead: string;
	let policyBase: string | undefined;
	let policyBaseRef: string | undefined;
	let policyWarning: string | undefined;

	try {
		parentHead = await localCommit(realTop, o.head ?? "HEAD", "head");
	} catch (e: unknown) {
		return { kind: "failed", message: errorMessage(e) };
	}

	if (scope === "uncommitted-only") {
		baseLabel = "HEAD";
		base = parentHead;
		// Trusted policy comes from `--base` (strict: fail if bad) or default base branch (stacked-PR precedent)
		if (o.base) {
			try {
				policyBase = await localCommit(realTop, o.base, "policy base");
				policyBaseRef = o.base;
			} catch (e: unknown) {
				return { kind: "failed", message: errorMessage(e) };
			}
		} else {
			const trustedRef = await findDefaultBase(realTop);
			if (trustedRef) {
				const trustedSha = await localCommit(realTop, trustedRef, "policy base").catch(() => undefined);
				if (trustedSha) {
					policyBase = trustedSha;
					policyBaseRef = trustedRef;
				}
			}
			if (!policyBase) {
				policyWarning = "No default base branch resolved; policy was read from HEAD.";
			}
		}
	} else {
		try {
			baseLabel = o.base ?? (await defaultBase(realTop));
			base = await localCommit(realTop, baseLabel, "base");
		} catch (e: unknown) {
			return { kind: "failed", message: errorMessage(e) };
		}
	}

	if (o.signal?.aborted) return { kind: "cancelled" };

	const realBranch =
		o.head && o.head !== "HEAD"
			? o.head
			: (await git(realTop, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim() || headLabel;
	const workspace = new Workspace(config.paths.mirrors, config.paths.worktrees);
	const repoId = localRepoId(realTop);
	let head = parentHead;
	let headInMirror = false;
	let skippedUntracked: string[] = [];
	let includedUntracked: string[] = [];
	let wipPinned = false;
	const releaseWipRef = async () => {
		if (!wipPinned) return;
		wipPinned = false;
		await git(workspace.mirrorPath(repoId), ["update-ref", "-d", `refs/bb/local/wip/${head}`]).catch(() => undefined);
		void workspace.pruneMirror(repoId);
	};

	const includeUntracked = o.includeUntracked ?? true;
	const designOn = o.design ?? true;

	try {
		if (scope === "committed") {
			const dirty = (await git(realTop, ["status", "--porcelain", "--untracked-files=normal"]).catch(() => "")).trim();
			if (dirty) emit("warning: uncommitted changes are not reviewed (only commits are)");
		} else {
			emit("snapshotting working tree…");
			const realSubject =
				(await git(realTop, ["log", "-1", "--format=%s", parentHead]).catch(() => "")).trim() || "working tree";
			const snap = await snapshotLocalWorkingTree(workspace, realTop, parentHead, {
				includeUntracked,
				subject: `${realSubject} (bumblebee working tree snapshot)`,
			});
			skippedUntracked = snap.skippedUntracked;
			includedUntracked = snap.includedUntracked;
			if (snap.dirty) {
				head = snap.sha;
				headInMirror = true;
				wipPinned = true;
			}
			if (o.signal?.aborted) {
				await releaseWipRef();
				return { kind: "cancelled" };
			}
			if (!snap.dirty && scope === "uncommitted-only") {
				const baseCfg = await loadBaseConfig(realTop, policyBase ?? base);
				if (!baseCfg.config.enabled) return { kind: "disabled" };
				return {
					kind: "done",
					report: emptyLocalReport({
						repo: repoId,
						repoPath: realTop,
						branch: realBranch,
						scope,
						headRef: headLabel,
						headSha: parentHead,
						baseRef: baseLabel,
						baseSha: base,
						problems,
						skippedUntracked,
						includedUntracked,
						...(policyWarning ? { policyWarning } : {}),
					}),
				};
			}
		}

		// 0-file fast path when `base === head` (still honouring base-branch `enabled: false` policy first)
		if (head === base) {
			const baseCfg = await loadBaseConfig(realTop, policyBase ?? base);
			if (!baseCfg.config.enabled) return { kind: "disabled" };
			return {
				kind: "done",
				report: emptyLocalReport({
					repo: repoId,
					repoPath: realTop,
					branch: realBranch,
					scope,
					headRef: headLabel,
					headSha: head,
					baseRef: baseLabel,
					baseSha: base,
					problems,
					skippedUntracked,
					includedUntracked,
					...(policyWarning ? { policyWarning } : {}),
				}),
			};
		}

		const settingsDigest = reviewSettings(config, harnessesConfig, designOn);
		const fullRequested = Boolean(o.full);
		const policySha = policyBase ?? base;
		const prior =
			o.historySource && !fullRequested && o.ai
				? await resolveLocalPrior({
						historyDir: config.paths.localHistory,
						repoId,
						realTop,
						mirror: workspace.mirrorPath(repoId),
						branch: realBranch,
						scope,
						head,
						parentHead,
						base,
						policySha,
						settingsDigest,
					})
				: undefined;

		const opened = openRun(
			config.paths.localRuns,
			{
				path: realTop,
				head,
				base,
				ai: o.ai,
				force: !!o.force,
				scope,
				policySha,
				settings: JSON.stringify({
					digest: settingsDigest,
					full: fullRequested,
					priorSha: prior?.sha ?? "",
				}),
			},
			Date.now(),
			{
				repoPath: realTop,
				headRef: headLabel,
				baseRef: baseLabel,
				headSha: head,
				...(headInMirror ? { parentSha: parentHead } : {}),
				...(policyBaseRef ? { policyBaseRef } : {}),
				scope,
				ai: o.ai,
				design: designOn,
				includeUntracked,
				force: !!o.force,
			},
		);
		if ("busy" in opened) {
			await releaseWipRef();
			return { kind: "running", pid: opened.busy.pid };
		}
		const run = opened;
		// `reviewRun`'s finally calls `releaseLocal()` which owns `refs/bb/local/wip/<head>` from here on
		wipPinned = false;
		activeRuns.set(run.id, {
			run,
			progress: emit,
			...(o.onScanProgress ? { scanProgress: o.onScanProgress } : {}),
			...(o.onSnapshot ? { snapshots: { sink: o.onSnapshot, startedAt: Date.now() } } : {}),
			...(prior ? { prior } : {}),
		});
		try {
			const outcome = await reviewRun(o, config, workspace, models, admission, harnesses, problems, {
				top: realTop,
				head,
				base,
				...(headInMirror ? { parentHead } : {}),
				headInMirror,
				...(policyBase ? { policyBase } : {}),
				...(policyBaseRef ? { policyBaseRef } : {}),
				branch: realBranch,
				headLabel,
				baseLabel,
				scope,
				design: designOn,
				full: fullRequested,
				settingsDigest,
				skippedUntracked,
				includedUntracked,
				...(policyWarning ? { policyWarning } : {}),
				run,
			});
			if (outcome.kind === "done" && o.historySource && outcome.report.files > 0) {
				try {
					const saved = saveReviewReport(config.paths.localHistory, outcome.report, {
						repoPath: realTop,
						scope,
						source: o.historySource,
						checkpoint: outcome.checkpoint,
					});
					return { kind: "done", report: saved.report, savedId: saved.id };
				} catch (e: unknown) {
					log.warn({ err: errorMessage(e) }, "local review: failed to persist report to local history");
				}
			}
			return outcome.kind === "done" ? { kind: "done", report: outcome.report } : outcome;
		} finally {
			run.close();
			activeRuns.delete(run.id);
			if (headInMirror) void workspace.pruneMirror(repoId);
		}
	} catch (e: unknown) {
		await releaseWipRef();
		throw e;
	}
}

async function reviewRun(
	o: LocalReviewOptions,
	config: Config,
	workspace: Workspace,
	models: MutableModels,
	admission: Admission,
	harnesses: HarnessRunner,
	problems: Problem[],
	r: {
		top: string;
		head: string;
		base: string;
		parentHead?: string;
		headInMirror: boolean;
		policyBase?: string;
		policyBaseRef?: string;
		branch: string;
		headLabel: string;
		baseLabel: string;
		scope: LocalReviewScope;
		design: boolean;
		full: boolean;
		settingsDigest: string;
		skippedUntracked: string[];
		includedUntracked: string[];
		policyWarning?: string;
		run: LocalRun;
	},
): Promise<LocalResult | { kind: "cancelled" } | { kind: "failed"; message: string }> {
	const { top, head, base, headLabel, baseLabel, run } = r;
	boot(config, workspace, models, admission, harnesses, o.onProgress);
	const harness = await openHarness(new MemoryStorage(), models, { tasks: [LocalReviewTask] });
	harness.resume();
	const input: LocalInput = {
		path: top,
		head,
		base,
		...(r.parentHead ? { parentHead: r.parentHead } : {}),
		headInMirror: r.headInMirror,
		...(r.policyBase ? { policyBase: r.policyBase } : {}),
		...(r.policyBaseRef ? { policyBaseRef: r.policyBaseRef } : {}),
		branch: r.branch,
		headLabel,
		baseLabel,
		scope: r.scope,
		run: run.id,
		ai: o.ai,
		design: r.design,
		force: !!o.force,
		full: r.full,
		wait: !!o.wait,
		settingsDigest: r.settingsDigest,
		problems,
		skippedUntracked: r.skippedUntracked,
		includedUntracked: r.includedUntracked,
		...(r.policyWarning ? { policyWarning: r.policyWarning } : {}),
	};
	const id = await harness.commit(async (tx: Tx) => {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		return tx.createTask(LocalReviewTask, input, { ownership: { kind: "conversation" }, conversationId: conv.id });
	}, ctx);
	let cancelled = false;
	const onAbort = () => {
		if (cancelled) return;
		cancelled = true;
		activeRuns.get(run.id)?.progress("cancelling…");
		harnesses.shutdown();
		void harness.abortTask(id, ctx).catch(() => undefined);
	};
	if (o.signal?.aborted) onAbort();
	else o.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const settled = await harness.waitForTask(id, ctx);
		const outcome = settled.state.outcome;
		if (cancelled || outcome?.status === "aborted") return { kind: "cancelled" };
		if (outcome?.status === "completed") return outcome.result;
		const err = outcome && "error" in outcome ? (outcome.error as { message?: unknown }) : undefined;
		return { kind: "failed", message: typeof err?.message === "string" ? err.message : (outcome?.status ?? "unknown") };
	} finally {
		o.signal?.removeEventListener("abort", onAbort);
		harnesses.shutdown();
		await harness.close(ctx).catch(() => undefined);
		// whatever happened (done, failed, stopped for a model, cancelled mid-wait): the run's worktree and refs go
		await releaseLocal(services().workspace, sourceOf(input), head);
	}
}

const sourceOf = (i: LocalInput, deltaLineage?: { readonly from: string; readonly to: string }) => ({
	kind: "local" as const,
	path: i.path,
	head: i.head,
	base: i.base,
	headRef: i.headLabel,
	baseRef: i.baseLabel,
	...(i.headInMirror ? { headInMirror: true } : {}),
	...(deltaLineage ? { deltaLineage } : {}),
	...(i.policyBase ? { policyBase: i.policyBase } : {}),
	...(i.policyBaseRef ? { policyBaseRef: i.policyBaseRef } : {}),
	run: i.run,
});

function reviewSettings(config: Config, harnessesConfig: HarnessesConfig, design: boolean): string {
	return JSON.stringify({ harnesses: harnessesConfig.digest, pipeline: config.pipeline, design });
}

function boot(
	config: Config,
	workspace: Workspace,
	models: MutableModels,
	admission: Admission,
	harnesses: HarnessRunner,
	progress?: (line: string) => void,
): void {
	setServices({
		config,
		log,
		models,
		harnesses,
		admission,
		geminiBudget: geminiBudgetFor(config.embed.dailyCalls),
		workspace,
		scanners: {
			...scannerSettingsFor(config),
			refreshOsv: (signal) => {
				progress?.("refreshing the offline vulnerability database (~260 MB, at most every 2 days)…");
				return refreshLocalOsvDb(config, signal);
			},
		},
		github: () => {
			throw new Error("a local review has no GitHub access");
		},
		botLogin: config.BB_BOT_LOGIN,
		settings: { maxReviews: 1, paused: false, debounceMs: 0 },
	});
}

function memoFor(runtime: AnyRuntime, context: Context, carried?: Readonly<Record<string, string>>): StageMemo {
	return async <T>(name: string, run: () => Promise<T>, accept?: (cached: T) => boolean): Promise<T> => {
		const ok = (v: T | undefined): v is T => v !== undefined && (!accept || accept(v));
		const key = `stage:${name}`;
		const prev = await runtime.memo<JsonObject>(key, context);
		if (prev && "done" in prev && ok(prev.done as T)) return prev.done as T;
		const was = carried?.[name];
		const kept = was ? (JSON.parse(was) as { done?: T }) : undefined;
		const out = kept && "done" in kept && ok(kept.done) ? kept.done : await run();
		if (storableStage(out)) await runtime.memo(key, JSON.parse(JSON.stringify({ done: out })) as JsonObject, context);
		return out;
	};
}

async function keepCarry(runtime: AnyRuntime, run: LocalRun, planDigest: string, context: Context): Promise<void> {
	try {
		const c = await collect(
			runtime,
			{
				stageOutput: async (name) => {
					const v = await runtime.memo<JsonObject>(`stage:${name}`, context);
					return v ? JSON.stringify(v) : undefined;
				},
			},
			context,
		);
		run.keep(merge(run.carried, { ...c, planDigest }));
	} catch (e: unknown) {
		log.warn({ err: errorMessage(e) }, "local review: couldn't keep the finished work");
	}
}

async function waitsSoFar(runtime: AnyRuntime, context: Context): Promise<number> {
	let n = 0;
	while (await runtime.memo<boolean>(`wait:${n}`, context)) n++;
	return n;
}

export const LocalReviewTask = defineTask<LocalInput, { phase: "review" }, LocalResult>({
	name: "bb.localReview",
	version: 1,
	initial: () => ({ phase: "review" }),
	phases: {
		review: async (task, runtime, context) => {
			const s = services();
			const i = task.input;
			const waits = await waitsSoFar(runtime, context);
			const active = must(activeRuns.get(i.run), "local review run not open");
			const { run, progress, scanProgress, snapshots, prior } = active;
			const carried = run.carried;
			let started: Prepared | undefined;
			try {
				progress(`fetching ${i.headLabel} and ${i.baseLabel}…`);
				const prepared = await use(runtime.taskId, carried, () =>
					prepare({
						source: sourceOf(i, prior?.deltaLineage),
						lastReviewedSha: !i.full && prior ? prior.sha : null,
						full: i.full || !prior,
						...(prior?.unreadPaths.length ? { unreadPaths: prior.unreadPaths } : {}),
						workspace: s.workspace,
						atlasDir: s.config.paths.atlas,
						planSettings: planSettings(s.config.pipeline),
						...(i.ai
							? {
									semanticGroup: (worktree, concerns) =>
										makeSemanticGrouper(runtime, { key: `local-${i.head.slice(0, 8)}`, worktree }, context)(concerns),
								}
							: {}),
					}),
				);
				started = prepared;
				if (!prepared.base.config.enabled) {
					run.finish();
					const disabled: LocalResult = { kind: "disabled" };
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result: disabled } }),
						context,
					);
					return;
				}
				if (prepared.incremental && prior) {
					progress(
						`incremental review: ${prepared.deltaPaths.length}/${prepared.changedPaths.length} file(s) changed since ${prepared.deltaFrom.slice(0, 7)}, ${prepared.plan.units.length} unit(s)`,
					);
				} else {
					progress(
						`reviewing ${prepared.changedPaths.length} file(s), ${prepared.plan.units.length} unit(s) (${i.baseLabel}…${i.headLabel} @ ${prepared.headSha.slice(0, 7)})`,
					);
				}
				const aiOn = i.ai && prepared.base.config.ai;
				const huntResolved = services().harnesses.resolve("hunt");
				const huntCap =
					poolCapsFromConfig(services().harnesses.config, s.config.harnesses.opusSlots)[huntResolved.pool] ??
					huntResolved.concurrency;
				const slots = Math.min(huntResolved.concurrency, huntCap);
				const codeUnits = prepared.plan.units.filter((u) => !u.aux).length;
				const files = readableFiles(prepared.plan.units);
				const refused = aiOn && prepared.plan.size === "tooLarge" && !i.force;

				scanProgress?.({ state: "running" });
				const scansP = scan(prepared, s.scanners, scratchFor(prepared.worktree, "scan"), runtime.signal).then(
					(res) => {
						scanProgress?.({
							state: "done",
							totalScanners: res.length,
							findings: res.reduce((n, x) => n + x.findings.length, 0),
							failedScanners: res.filter((x) => x.completion !== "ok" && x.completion !== "skipped").length,
						});
						return res;
					},
					(err: unknown) => {
						scanProgress?.({ state: "failed" });
						throw err;
					},
				);
				void scansP.catch(() => undefined);

				if (aiOn && !refused) {
					const e = estimate(codeUnits, files, slots);
					progress(`running scanners & AI review (~${e.low}–${e.high} min)…`);
				} else {
					progress("running scanners…");
				}
				// Use the real HEAD commit subject rather than any synthetic WIP commit message
				const title = await commitTitle(prepared, i.parentHead);
				const carriedStages =
					carried && (!carried.planDigest || carried.planDigest === prepared.plan.digest) ? carried.stages : undefined;
				const activePrior = prepared.incremental && prior ? prior : undefined;
				const stages = () =>
					runStages(
						runtime,
						{
							prepared,
							scans: scansP,
							pr: { title, body: "" },
							aiOn,
							design: i.design,
							aiOffReason: i.ai ? "AI review disabled in repo config" : "AI review not requested (--no-ai)",
							forced: i.force,
							...(activePrior && Object.keys(activePrior.ledger).length > 0
								? {
										recheck: (stage1Findings) =>
											recheckPreparedLedger(
												runtime,
												{
													key: `recheck-local-${prepared.headSha.slice(0, 8)}`,
													prepared,
													ledger: activePrior.ledger,
													stage1Findings,
													pr: { title, body: "" },
													excludeFps: activePrior.droppedFps,
												},
												context,
											),
									}
								: {}),
							memo: memoFor(runtime, context, carriedStages),
						},
						context,
					);
				if (carried && aiOn && waits === 0)
					progress(
						`picking up where the last run of this review stopped (${Object.keys(carried.subagents).length} finished job(s))…`,
					);
				let timings: ProgressTimings | undefined;
				const r = aiOn
					? await withProgress(
							{
								sink: snapshots?.sink ?? (() => undefined),
								...(snapshots ? { startedAt: snapshots.startedAt } : { tickMs: 0 }),
								estimate: estimateSteps(codeUnits, files, slots),
								onTimings: (t) => {
									timings = t;
								},
							},
							() => use(runtime.taskId, carried, stages),
						)
					: await use(runtime.taskId, carried, stages);
				const scans = await scansP;
				const verified = r.funnel.verify;
				const a = assess({
					prepared,
					scans,
					ai: r.ai,
					checks: r.checks,
					design: r.design,
					funnel: r.funnel,
					coverage: r.coverage,
					recheck: r.recheck,
					aiCoverage: r.aiCoverage,
					ledger: activePrior?.ledger ?? {},
				});
				const v = await a.settle();

				const untrackedSet = new Set(i.includedUntracked);
				const blockingFindings = hydrateBlockingFindings(a, scans, r.checks.findings ?? [], untrackedSet);
				const fix = carryForwardFix(
					fixList(a, v.confidence, untrackedSet),
					a,
					v,
					prepared.headSha,
					activePrior,
					untrackedSet,
				);
				const also = carryForwardUnscored(
					alsoOpen(a, v.confidence, untrackedSet),
					a,
					v,
					prepared,
					new Set([...blockingFindings, ...fix].map((x) => x.fp)),
					activePrior?.alsoOpen,
					untrackedSet,
				);
				const inline = a.agg.inline.flatMap((g) => g.members.map((m) => localFinding(m, untrackedSet)));
				const summaryOnly = a.agg.summaryOnly.map((m) => localFinding(m, untrackedSet));
				const classified = classifyFunnelFindings(
					a.findings,
					prepared.base.config.minSeverity,
					new Set([...blockingFindings, ...fix, ...also].map((x) => x.fp)),
				);
				const projectEntry = (e: { finding: Finding; fp: string; note?: string }): LocalFinding => ({
					...findingToLocal(e.finding, e.fp, untrackedSet),
					...(e.note ? { note: e.note } : {}),
				});
				const worthFindings = carryForwardUnscored(
					classified.review.map(projectEntry),
					a,
					v,
					prepared,
					new Set([...blockingFindings, ...fix, ...also].map((x) => x.fp)),
					activePrior?.worthFindings,
					untrackedSet,
				);
				const unchecked = classified.unchecked.map(projectEntry);
				const refuted = classified.refuted.map(projectEntry);

				// Capture bounded code & diff snippets while mirror is live so persisted history is self-contained
				await captureFindingContexts(prepared.mirror, prepared.mergeBase, prepared.headSha, [
					...blockingFindings,
					...fix,
					...worthFindings,
					...also,
					...unchecked,
					...refuted,
				]).catch(() => undefined);

				// Flag if the diff itself touches policy or ignore files
				const touchedPolicy = await changedPathsOf(prepared.mirror, prepared.mergeBase, prepared.headSha)
					.then((paths) =>
						paths.filter(
							(p) =>
								p.startsWith(".bumblebee/") ||
								p === ".gitignore" ||
								p.endsWith("/.gitignore") ||
								p === ".gitleaksignore",
						),
					)
					.catch(() => []);
				const policyWarning = [
					i.policyWarning,
					touchedPolicy.length > 0
						? `Diff touches policy/ignore files (${touchedPolicy.slice(0, 5).join(", ")}). Base-branch policy was applied.`
						: undefined,
				]
					.filter(Boolean)
					.join(" ");

				const report: LocalReport = {
					schemaVersion: 1,
					repo: prepared.repo,
					repoPath: i.path,
					branch: i.branch,
					scope: i.scope,
					head: { ref: i.headLabel, sha: prepared.headSha },
					base: { ref: i.baseLabel, sha: prepared.baseSha },
					mergeBase: prepared.mergeBase,
					files: prepared.changedPaths.length,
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
					blockingFindings,
					fix,
					...(worthFindings.length ? { worthFindings } : {}),
					alsoOpen: also,
					...(unchecked.length || refuted.length ? { funnelFindings: { unchecked, refuted } } : {}),
					inline,
					summaryOnly,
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
						status: r.design.status,
						...(r.design.markdown ? { markdown: r.design.markdown } : {}),
						...(r.design.detail ? { detail: r.design.detail } : {}),
					},
					gaps: r.coverage.gaps.map((g) => ({ stage: g.stage, paths: [...g.paths], reason: g.reason })),
					configErrors: prepared.base.configErrors,
					problems: i.problems,
					...(i.skippedUntracked.length ? { skippedUntracked: i.skippedUntracked } : {}),
					...(i.includedUntracked.length ? { includedUntracked: i.includedUntracked } : {}),
					...(policyWarning ? { policyWarning } : {}),
					...(activePrior
						? {
								incremental: {
									fromReviewId: activePrior.reviewId,
									fromSha: prepared.deltaFrom,
									deltaFiles: prepared.deltaPaths.length,
									totalFiles: prepared.changedPaths.length,
									...(r.recheck && r.recheck.status !== "skipped"
										? { rechecked: r.recheck.checked, fixed: v.fixedNow.length, stillOpen: r.recheck.stillOpen }
										: v.fixedNow.length > 0
											? { fixed: v.fixedNow.length }
											: {}),
								},
							}
						: {}),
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
				const checkpoint: LocalReviewCheckpoint = {
					ledger: v.nextLedger,
					...(r.coverage.unread.length ? { unreadPaths: [...r.coverage.unread] } : {}),
					...(i.parentHead ? { parentHeadSha: i.parentHead } : {}),
					settingsDigest: i.settingsDigest,
					policySha: prepared.defaultSha,
				};
				const result = deepRedact(JSON.parse(JSON.stringify({ kind: "done", report, checkpoint }))) as LocalResult;
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
				run.finish();
			} catch (e: unknown) {
				const keep = () => (started ? keepCarry(runtime, run, started.plan.digest, context) : Promise.resolve());
				if (runtime.signal.aborted) {
					await keep();
					throw e;
				}
				if (!(e instanceof RetryLater)) {
					await keep();
					const message = redactSecrets(errorMessage(e)).slice(0, 2000);
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
						context,
					);
					return;
				}
				const d = decideUnavailable(e, { policy: i.wait ? "wait" : "fail", retries: waits, timeZone: "local" });
				if (d.kind === "wait") {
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

function emptyLocalReport(o: {
	repo: string;
	repoPath: string;
	branch: string;
	scope: LocalReviewScope;
	headRef: string;
	headSha: string;
	baseRef: string;
	baseSha: string;
	problems: Problem[];
	skippedUntracked: string[];
	includedUntracked: string[];
	policyWarning?: string;
}): LocalReport {
	return {
		schemaVersion: 1,
		repo: o.repo,
		repoPath: o.repoPath,
		branch: o.branch,
		scope: o.scope,
		head: { ref: o.headRef, sha: o.headSha },
		base: { ref: o.baseRef, sha: o.baseSha },
		mergeBase: o.baseSha,
		files: 0,
		plan: { units: 0, lines: 0, size: "normal", skipped: [] },
		gate: { conclusion: "success", reasons: [], blocking: [], incomplete: [], waived: [] },
		scans: [],
		blockingFindings: [],
		fix: [],
		alsoOpen: [],
		inline: [],
		summaryOnly: [],
		funnel: null,
		confidence: { band: 5, headline: "Nothing to review", reason: "No changed files in scope.", counted: 0 },
		humanTriggers: [],
		aiCoverage: { full: true, reasons: [] },
		ai: { status: "skipped", detail: "no changed files", models: [], tokens: 0, usd: 0 },
		design: { status: "skipped", detail: "no changed files" },
		gaps: [],
		configErrors: [],
		problems: o.problems,
		...(o.skippedUntracked.length ? { skippedUntracked: o.skippedUntracked } : {}),
		...(o.includedUntracked.length ? { includedUntracked: o.includedUntracked } : {}),
		...(o.policyWarning ? { policyWarning: o.policyWarning } : {}),
	};
}

/** The newest real commit's subject stands in for a PR title (never a synthetic WIP commit subject). */
async function commitTitle(p: Prepared, parentHead?: string): Promise<string> {
	const sha = parentHead ?? p.headSha;
	return (await git(p.mirror, ["log", "-1", "--format=%s", sha]).catch(() => "")).trim();
}

/** Hydrate `blockingFindings` 1:1 with `computeGate()`'s raw source (`scans` + deterministic blocking checks). */
function hydrateBlockingFindings(
	a: Assessment,
	scans: readonly ScanResult[],
	checkFindings: readonly Finding[],
	untracked: ReadonlySet<string>,
): LocalFinding[] {
	const rawByFp = new Map<string, Finding>();
	for (const s of scans) {
		for (const f of s.findings) {
			if (isDeterministic(f) && f.blocking) rawByFp.set(fingerprint(f), f);
		}
	}
	for (const f of checkFindings) {
		if (f.origin.kind === "check" && isDeterministic(f) && f.blocking) rawByFp.set(fingerprint(f), f);
	}
	const aggByFp = new Map<string, Placed>();
	for (const p of a.agg.all) aggByFp.set(p.fp, p);

	return a.gate.blocking.map((b) => {
		const raw = rawByFp.get(b.fp);
		if (raw) return findingToLocal(raw, b.fp, untracked);
		const placed = aggByFp.get(b.fp);
		if (placed) return localFinding(placed, untracked);
		return {
			fp: b.fp,
			path: b.path,
			line: 1,
			endLine: 1,
			severity: "critical",
			title: b.title,
			body: `Blocking finding reported by \`${b.tool}\`.`,
			source: b.tool,
			blocking: true,
			verified: true,
			deterministic: true,
			...(untracked.has(b.path) ? { untracked: true } : {}),
		};
	});
}

function fixList(a: Assessment, c: ConfidenceResult, untracked: ReadonlySet<string>): LocalFinding[] {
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
		.map((p) => localFinding(p, untracked));
}

function alsoOpen(a: Assessment, c: ConfidenceResult, untracked: ReadonlySet<string>): LocalFinding[] {
	const counted = new Set(c.counted.map((x) => x.fp));
	const blocking = new Set(a.gate.blocking.map((b) => b.fp));
	return [...a.agg.inline.flatMap((g) => g.members), ...a.agg.summaryOnly, ...(a.agg.alreadyShown ?? [])]
		.filter((p) => !counted.has(p.fp) && !blocking.has(p.fp))
		.map((p) => localFinding(p, untracked));
}

function findingToLocal(f: Finding, fp: string, untracked: ReadonlySet<string>): LocalFinding {
	return {
		fp,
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
		...(f.side ? { side: f.side } : {}),
		...(untracked.has(f.path) ? { untracked: true } : {}),
	};
}

function localFinding(x: Placed, untracked: ReadonlySet<string>): LocalFinding {
	return findingToLocal(x.finding, x.fp || fingerprint(x.finding), untracked);
}

/**
 * Find the newest complete local review on the same branch/base/settings that can serve as an incremental delta
 * baseline (linear history, no merge commits, matching merge-base and policy). Returns undefined to trigger a full run.
 */
async function resolveLocalPrior(o: {
	historyDir: string;
	repoId: string;
	realTop: string;
	mirror: string;
	branch: string;
	scope: LocalReviewScope;
	head: string;
	parentHead: string;
	base: string;
	policySha: string;
	settingsDigest: string;
}): Promise<LocalPriorState | undefined> {
	if (!isRealBranch(o.branch)) return undefined;
	const curMergeBase = (await git(o.realTop, ["merge-base", o.base, o.parentHead]).catch(() => "")).trim();
	if (!curMergeBase) return undefined;
	const branchReviews = listRepoReviews(o.historyDir, o.repoId).filter((e) => e.meta.branch === o.branch);
	const triagedEntry = latestTriagedEntry(branchReviews);
	for (const entry of branchReviews) {
		const m = entry.meta;
		if (m.baseSha !== o.base) continue;
		if (m.headSha === o.head) continue;
		const scopeCompatible =
			o.scope === "uncommitted-only" ? m.scope === "uncommitted-only" : m.scope !== "uncommitted-only";
		if (!scopeCompatible) continue;
		const cp = loadReviewCheckpoint(o.historyDir, o.repoId, m.id);
		if (!cp || cp.settingsDigest !== o.settingsDigest || cp.policySha !== o.policySha) continue;
		const loaded = loadReview(o.historyDir, o.repoId, m.id);
		if (!loaded) continue;
		const r = loaded.report;
		if (r.ai.status !== "done" || !r.aiCoverage.full) continue;
		if (r.mergeBase !== curMergeBase) continue;
		const priorParent = cp.parentHeadSha ?? r.head.sha;
		if (!(await isLinearHistory(o.realTop, priorParent, o.parentHead))) continue;
		if (cp.parentHeadSha) {
			const hasSnapshot = await git(o.mirror, ["cat-file", "-e", `${r.head.sha}^{commit}`])
				.then(() => true)
				.catch(() => false);
			if (!hasSnapshot) continue;
		}
		const priorFindings = collectReportFindings(r);
		const findingsByFp = new Map<string, LocalFinding>();
		for (const f of priorFindings) findingsByFp.set(f.fp, f);
		const priorTriaged =
			triagedEntry && triagedEntry.meta.id !== loaded.id
				? loadReview(o.historyDir, o.repoId, triagedEntry.meta.id)
				: undefined;
		const matches = resolvePriorMatches(priorFindings, {
			prior: { report: loaded.report, triage: loaded.triage },
			...(priorTriaged ? { priorTriage: { report: priorTriaged.report, triage: priorTriaged.triage } } : {}),
		});
		const droppedFps = new Set<string>();
		for (const f of priorFindings) {
			if (matches.get(f.fp)?.priorDecision === "drop") droppedFps.add(f.fp);
		}
		return {
			reviewId: loaded.id,
			sha: r.head.sha,
			...(cp.parentHeadSha ? { deltaLineage: { from: priorParent, to: o.parentHead } } : {}),
			ledger: cp.ledger,
			unreadPaths: cp.unreadPaths ?? [],
			findingsByFp,
			worthFindings: r.worthFindings ?? [],
			alsoOpen: r.alsoOpen ?? [],
			droppedFps,
		};
	}
	return undefined;
}

function carryForwardFix(
	fresh: LocalFinding[],
	a: Assessment,
	v: Verdict,
	headSha: string,
	prior: LocalPriorState | undefined,
	untracked: ReadonlySet<string>,
): LocalFinding[] {
	if (!prior) return fresh;
	const seen = new Set([...a.agg.all.map((p) => p.fp), ...fresh.map((f) => f.fp)]);
	const blocking = new Set(a.gate.blocking.map((b) => b.fp));
	const out = [...fresh];
	for (const c of v.confidence.counted) {
		if (c.weight <= 0 || seen.has(c.fp) || blocking.has(c.fp)) continue;
		const entry = v.nextLedger[c.fp];
		if (!entry) continue;
		const prev = prior.findingsByFp.get(c.fp);
		let note = prev?.note;
		if (entry.recheck?.sha === headSha) {
			if (entry.recheck.status === "fixed") {
				note = entry.recheck.note
					? `Recheck: likely fixed (${entry.recheck.note}) — file not re-read in full`
					: "Recheck: likely fixed (file not re-read in full)";
			} else if (entry.recheck.status === "confirmed" && entry.recheck.note) {
				note = `Recheck: still open — ${entry.recheck.note}`;
			}
		} else if (entry.status === "unknown" && !note) {
			note = "Possibly fixed (recheck unverified)";
		}
		out.push({
			fp: entry.fp,
			path: entry.path,
			line: entry.startLine,
			endLine: entry.endLine,
			severity: entry.severity,
			title: entry.title,
			body: prev?.body ?? entry.claim ?? entry.title,
			source: prev?.source ?? entry.origin,
			blocking: false,
			verified: entry.verify === "confirmed",
			...(entry.deterministic ? { deterministic: true } : {}),
			...(prev?.suggestion ? { suggestion: prev.suggestion } : {}),
			...(prev?.side ? { side: prev.side } : {}),
			...(note ? { note } : {}),
			...(untracked.has(entry.path) ? { untracked: true } : {}),
		});
		seen.add(c.fp);
	}
	return out.sort(
		(x, y) => SEVERITY_RANK[y.severity] - SEVERITY_RANK[x.severity] || x.path.localeCompare(y.path) || x.line - y.line,
	);
}

function carryForwardUnscored(
	fresh: LocalFinding[],
	a: Assessment,
	v: Verdict,
	prepared: Prepared,
	excludeFps: ReadonlySet<string>,
	priorList: readonly LocalFinding[] | undefined,
	untracked: ReadonlySet<string>,
): LocalFinding[] {
	if (!priorList || priorList.length === 0) return fresh;
	const seen = new Set([...a.agg.all.map((p) => p.fp), ...fresh.map((f) => f.fp), ...excludeFps]);
	const prPaths = new Set(prepared.changedPaths);
	const touched = new Set([...prepared.deltaPaths, ...(prepared.revertedPaths ?? [])]);
	const out = [...fresh];
	for (const prev of priorList) {
		if (seen.has(prev.fp) || !prPaths.has(prev.path) || touched.has(prev.path)) continue;
		const entry = v.nextLedger[prev.fp];
		if (entry && (entry.status === "fixed" || entry.status === "waived")) continue;
		out.push({ ...prev, ...(untracked.has(prev.path) ? { untracked: true } : {}) });
		seen.add(prev.fp);
	}
	return out;
}
