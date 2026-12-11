/**
 * bb.review: debounce → prepare → scan → ai → gate+aggregate → publish → finish.
 * Every phase's output is stored in a task-scoped doc, so a restart resumes at the next phase.
 * Supersede: the router aborts this task; `abort` completes its Check Run as cancelled and releases the slot.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, defineTask, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { FORCE_LABEL } from "../../config/constants.ts";
import { matchesAny } from "../../config/repo-config.ts";
import { errorMessage, isRecord, isTransientNetworkError, serializeError, toError } from "../../core/errors.ts";
import type { Finding } from "../../core/finding.ts";
import { must } from "../../core/must.ts";
import { type PrKey, parsePrKey } from "../../core/pr-key.ts";
import { redactSecrets } from "../../core/redact.ts";
import { isAncestor, prDiff, showFile } from "../../git/workspace.ts";
import { toReviewComment } from "../../github/diff.ts";
import { checkExternalId, outboxKey, Publisher, withdrawApprovals } from "../../github/outbox.ts";
import { graphFor } from "../../index/imports.ts";
import type { CommentGroup } from "../../review/aggregate.ts";
import { type ApprovalDecision, decideApproval } from "../../review/approval.ts";
import { fileWeights, generatedByHeader, isSkippable } from "../../review/areas.ts";
import { assess } from "../../review/assess.ts";
import type { ChecksOutcome } from "../../review/checks.ts";
import { type CodeownerRule, parseCodeowners } from "../../review/codeowners.ts";
import {
	type ConfidenceCoverage,
	type ConfidenceResult,
	countsTowardMerge,
	deterministicHumanReview,
} from "../../review/confidence.ts";
import type { Coverage } from "../../review/coverage.ts";
import { chooseDescribeMode, type DescribeOutcome, describeBranch, pruneOverviewPaths } from "../../review/describe.ts";
import type { DesignOutcome } from "../../review/design/task.ts";
import type { FunnelWork } from "../../review/funnel.ts";
import type { GateResult } from "../../review/gate.ts";
import type { HuntOutcome } from "../../review/hunt.ts";
import { mergeConcurrentLedger } from "../../review/ledger.ts";
import { stripDescriptionBlock } from "../../review/markers.ts";
import {
	type AiOutcome,
	changedPathsOf,
	type Prepared,
	prepare,
	scan,
	scratchFor,
	touchedPathsOf,
} from "../../review/pipeline.ts";
import { estimate, planSettings, readableFiles } from "../../review/plan.ts";
import { type RecheckOutcome, recheckOpenFindings, selectRecheckCandidates } from "../../review/recheck.ts";
import { renderCheck, renderComment, renderDescription, renderSummary, type SizeNote } from "../../review/render.ts";
import { buildCallerIndex, formatRepoTree, listRepoPaths } from "../../review/repo-context.ts";
import { makeSemanticGrouper } from "../../review/semantic-group.ts";
import { runStages, storableStage } from "../../review/stages.ts";
import type { PathTopic } from "../../review/topics.ts";
import { services } from "../../runtime.ts";
import type { ScanResult } from "../../scanners/types.ts";
import { captureError, withTaskScope } from "../../sentry.ts";
import { type CarryScope, clear as clearCarry, collect, load, loadSubagentsForHead, save, use } from "../carry.ts";
import {
	LedgerDoc,
	type LedgerEntry,
	OutboxDoc,
	OverviewDoc,
	type PendingReview,
	type PrState,
	PrStateDoc,
	type ReviewReason,
	SlotsDoc,
	type StoredOverview,
} from "../docs.ts";
import { enqueueWaiting, kick, releaseSlot } from "../slots.ts";
import { clockTime, decideUnavailable, MAX_MODEL_RETRIES, RetryLater } from "../unavailable.ts";
import type { AnyRuntime } from "../util.ts";

export type ReviewInput = {
	pr: PrKey;
	generation: number;
	epoch: number;
	headSha: string;
	baseSha: string;
	baseRef: string;
	reason: ReviewReason;
	full: boolean;
	aiEnabled: boolean;
	/** `@bumblebee review --force` by this writer: review in full even above the size ceiling (this head only). */
	force?: string;
	/** Re-run of gate + summary/description only (after a waiver or suppression), skipping AI review. */
	gateOnly?: true;
	/** Times this review already stopped for an unavailable model and was queued again. */
	retry?: number;
	installationId: number;
};

type Phase = "debounce" | "prepare" | "scan" | "ai" | "publish" | "finish";
type Checkpoint = { phase: Phase };
type ReviewResult = { conclusion: string; posted: number } | null;

/** Per-run work products (task-scoped: retired automatically when the task ends). Stored as one JSON blob. */
type Work = {
	prepared: Prepared | null;
	checkRunId: number | null;
	scans: ScanResult[] | null;
	ai: AiOutcome | null;
	checks: ChecksOutcome | null;
	design: DesignOutcome | null;
	funnel: FunnelWork | null;
	recheck?: RecheckOutcome | null;
	describe?: DescribeOutcome | null;
	overview?: StoredOverview | null;
	overviewStale?: boolean;
	unitSummariesByPath?: Record<string, string>;
	/** Per-path hunter topics for the code-owner lines (stored ones still in the PR, updated by this run). */
	topicsByPath?: Record<string, string>;
	aiCoverage?: { sha: string; full: boolean; reasons: string[] } | null;
	conclusion: string | null;
	posted: number;
	/** The review plan's coverage (gaps, unread paths, per-origin re-read paths), from the ai phase. */
	coverage?: Coverage;
	/** Code paths no reviewer read this run (set at publish; finish stores them on the PR). */
	unread?: string[];
	/** The force-review label was on the PR when the review started (read from GitHub in prepare). */
	forceLabelLive?: boolean;
	/** When the review started (prepare), for a forced review's actual time. */
	startedAt?: number;
	/** The size policy's outcome for this review (plan §3.8). */
	size?: { kind: "normal" | "large" | "refused" | "forced"; forcedBy?: { by: string; via: "label" | "command" } };
};
const EMPTY_WORK: Work = {
	prepared: null,
	checkRunId: null,
	scans: null,
	ai: null,
	checks: null,
	design: null,
	funnel: null,
	conclusion: null,
	posted: 0,
};
const WorkDoc = defineDocFamily<{ json: string }, null>({
	kind: "bb.reviewWork",
	version: 1,
	scope: "task",
	family: true,
	initial: () => ({ json: JSON.stringify(EMPTY_WORK) }),
	checkpointWhen: () => true,
});

async function work(runtime: AnyRuntime, context: Context): Promise<Work | undefined> {
	const d = await runtime.snapshot(WorkDoc, runtime.taskId, "w", context);
	if (!d) return undefined;
	try {
		return JSON.parse(d.json) as Work;
	} catch (e: unknown) {
		throw new Error(`corrupt WorkDoc for task ${runtime.taskId}: ${errorMessage(e)}`);
	}
}
async function requireWork(runtime: AnyRuntime, context: Context): Promise<{ w: Work; prepared: Prepared }> {
	const w = must(await work(runtime, context), `missing WorkDoc for task ${runtime.taskId}`);
	const prepared = must(w.prepared, `missing Prepared state for task ${runtime.taskId}`);
	return { w, prepared };
}
async function saveWork(runtime: AnyRuntime, context: Context, next: Phase, patch: (w: Work) => void): Promise<void> {
	await runtime.commit(async (tx: Tx) => {
		const d = await tx.doc(WorkDoc, runtime.taskId, "w", null);
		const w = JSON.parse(d.json) as Work;
		patch(w);
		d.json = JSON.stringify(w);
		return { status: "running", checkpoint: { phase: next } };
	}, context);
}

/**
 * Durable per-task memo of a completed model stage. A stage's tool results are collected in memory, so a rerun of
 * the `ai` phase (restart, or `RetryLater` from a later stage) that reuses a finished durable turn would see none of
 * them; storing the stage's output keeps it. Failed outcomes are not stored, so they are retried.
 */
async function stage<T>(
	runtime: AnyRuntime,
	name: string,
	context: Context,
	run: () => Promise<T>,
	/** Stage outputs carried over from a review that stopped for a model (`StageCarryDoc`), by stage name. */
	carried?: Readonly<Record<string, string>>,
	accept?: (cached: T) => boolean,
): Promise<T> {
	const ok = (v: T | undefined): v is T => v !== undefined && (!accept || accept(v));
	const d = await runtime.snapshot(WorkDoc, runtime.taskId, `stage:${name}`, context);
	const prev = d ? (JSON.parse(d.json) as { done?: T }) : undefined;
	if (prev && "done" in prev && ok(prev.done)) return prev.done;
	const was = carried?.[name];
	const kept = was ? (JSON.parse(was) as { done?: T }) : undefined;
	const out = kept && "done" in kept && ok(kept.done) ? kept.done : await run();
	if (storableStage(out))
		await runtime.commit(async (tx: Tx) => {
			(await tx.doc(WorkDoc, runtime.taskId, `stage:${name}`, null)).json = JSON.stringify({ done: out ?? null });
			return undefined;
		}, context);
	return out;
}

async function superseded(runtime: AnyRuntime, input: ReviewInput, context: Context): Promise<boolean> {
	const st = await runtime.snapshot(PrStateDoc, input.pr, context);
	const yes = !st || st.closed || st.draft || st.generation !== input.generation || st.epoch !== input.epoch;
	if (yes)
		services().log.info(
			{
				pr: input.pr,
				gen: input.generation,
				state: st ? { gen: st.generation, epoch: st.epoch, closed: st.closed, draft: st.draft } : null,
			},
			"review superseded",
		);
	return yes;
}

/**
 * Outbox key and Check Run external_id: stable across restarts of ONE task, distinct for a new task at the same
 * generation (manual re-review, check rerequest, post-waiver gate), which must create its own check and intents.
 */
const runKeyFor = (runtime: AnyRuntime, input: ReviewInput) => `${input.pr}:${input.generation}.${runtime.taskId}`;
const runIdFor = (runtime: AnyRuntime, input: ReviewInput) => `${input.generation}.${runtime.taskId}`;

function publisherFor(runtime: AnyRuntime, input: ReviewInput, context: Context): Publisher {
	const s = services();
	const { owner, repo, number } = parsePrKey(input.pr);
	const runKey = runKeyFor(runtime, input);
	return new Publisher({
		gh: s.github(input.installationId),
		owner,
		repo,
		number,
		runKey,
		runId: runIdFor(runtime, input),
		commit: async <T>(change: (tx: Tx) => T | Promise<T>, ctx: Context): Promise<T> => {
			let value: T | undefined;
			await runtime.commit(async (tx: Tx) => {
				value = await change(tx);
				return undefined;
			}, ctx);
			return value as T;
		},
		snapshot: (key) => runtime.snapshot(OutboxDoc, key, context),
		context,
		botLogin: s.botLogin,
	});
}

/**
 * Fault guard: a phase that throws would end the task `faulted` WITHOUT running finish/abort, leaking its slot and
 * leaving its Check Run in progress. Every phase runs through `guarded`, which on error records it, fails the check
 * as "infrastructure error" (fail closed), releases the slot, and ends the task `failed`. Aborts (supersede/close)
 * propagate untouched so the abort handler runs. A model that is unavailable for longer than an in-process wait
 * (`RetryLater`) ends the review too, but says so and queues its own re-review (`stopForModel`).
 */
function guarded<P extends Phase>(
	phase: P,
	fn: (task: { input: ReviewInput }, runtime: AnyRuntime, context: Context) => Promise<void>,
) {
	return (task: { input: ReviewInput }, runtime: AnyRuntime, context: Context): Promise<void> =>
		withTaskScope(async () => {
			try {
				await fn(task, runtime, context);
			} catch (e: unknown) {
				if (runtime.signal.aborted) throw e;
				if (e instanceof RetryLater) return stopForModel(runtime, task.input, phase, e, context);
				// raw service/subprocess errors can carry credentials (e.g. git argv): redact before logging or storing,
				// and never publish them; the Check Run gets a fixed message with the phase and task id to correlate
				const message = redactSecrets(errorMessage(e));
				try {
					services().log.error(
						{
							pr: task.input.pr,
							phase,
							task: runtime.taskId,
							generation: task.input.generation,
							err: serializeError(e),
						},
						"review phase failed",
					);
				} catch {
					/* no logger */
				}
				captureError(e, {
					component: "task.review",
					level: isTransientNetworkError(e) ? "warning" : "error",
					tags: { phase },
					fingerprint: ["task.review", phase, toError(e).name],
					extra: {
						pr: task.input.pr,
						taskId: runtime.taskId,
						generation: task.input.generation,
						headSha: task.input.headSha,
						reason: task.input.reason,
					},
				});
				await failReview(runtime, task.input, phase, context, {
					title: "Bumblebee hit an internal error",
					summary: `Phase \`${phase}\` failed (task ${runtime.taskId}; details are in the server log).\n\nRe-run the check or comment \`@bumblebee review\`.`,
					withdrawal: `Bumblebee withdrew its auto-approval: the review of \`${task.input.headSha.slice(0, 7)}\` failed.`,
					error: `${phase}: ${message.slice(0, 1000)}`,
				});
			}
		});
}

/**
 * End a review that can't go on: fail its Check Run closed (creating one if it failed before its check existed),
 * withdraw a standing approval, drop the worktree, release the slot and end the task `failed`. `andThen` runs in the
 * terminal commit (a rate-limited review queues its re-review there). Best effort up to the commit, which must land.
 */
async function failReview(
	runtime: AnyRuntime,
	input: ReviewInput,
	phase: Phase,
	context: Context,
	a: { title: string; summary: string; withdrawal: string; error: string; andThen?: (tx: Tx) => Promise<void> },
): Promise<void> {
	try {
		const s = services();
		const w = await work(runtime, context).catch(() => undefined);
		const { owner, repo, number } = parsePrKey(input.pr);
		const failed = { status: "completed" as const, conclusion: "failure" as const, title: a.title, summary: a.summary };
		const gh = s.github(input.installationId);
		const checkRunId = await checkRunIdFor(runtime, input, w, context).catch(() => null);
		if (checkRunId)
			await gh.updateCheckRun(owner, repo, checkRunId, failed).catch((err: unknown) => {
				s.log.warn({ pr: input.pr, phase, err: serializeError(err) }, "failed to mark check run failed");
			});
		// failed before its check existed (e.g. in prepare): fail closed with a completed check of its own,
		// under this run's external_id so a retry of this path finds it instead of adding another
		else {
			const ext = checkExternalId(runKeyFor(runtime, input), runIdFor(runtime, input));
			if (!(await gh.findCheckRun(owner, repo, input.headSha, ext, "Bumblebee").catch(() => undefined)))
				await gh
					.createCheckRun(owner, repo, { headSha: input.headSha, externalId: ext, name: "Bumblebee", ...failed })
					.catch((err: unknown) => {
						s.log.warn({ pr: input.pr, phase, err: serializeError(err) }, "failed to create failure check run");
					});
		}
		// a failed review vouches for nothing: withdraw any standing Bumblebee approval (best effort)
		await withdrawApprovals(gh, owner, repo, number, { botLogin: s.botLogin, message: a.withdrawal }).catch(
			(err: unknown) => {
				s.log.error(
					{ pr: input.pr, phase, err: serializeError(err) },
					"auto-approval withdrawal failed after review failure: a Bumblebee approval may still stand",
				);
			},
		);
		// the worktree path is deterministic: remove it even when `prepared` was never saved
		const name = `pr${number}-g${input.generation}`;
		await s.workspace
			.remove(
				w?.prepared
					? { mirror: w.prepared.mirror, worktree: w.prepared.worktree }
					: {
							mirror: s.workspace.mirrorPath(`${owner}/${repo}`),
							worktree: s.workspace.worktreePath(`${owner}/${repo}`, name),
						},
			)
			.catch((err: unknown) => {
				s.log.warn({ pr: input.pr, phase, err: serializeError(err) }, "failed to remove worktree after failure");
			});
	} catch {
		/* best effort */
	}
	await runtime.commit(async (tx: Tx) => {
		await a.andThen?.(tx);
		await release(tx, input.pr, runtime.taskId);
		return { status: "terminal", outcome: { status: "failed", error: { message: a.error } } };
	}, context);
}

/**
 * What a carried result must match besides the code: whether AI reads code, and whether it's forced past the size
 * ceiling (the same inputs `runStages` decides by).
 */
function carryScope(input: ReviewInput, w: Work, p: Prepared, st: PrState | undefined): CarryScope {
	return {
		generation: input.generation,
		headSha: p.headSha,
		deltaFrom: p.deltaFrom,
		configSha: p.defaultSha,
		aiOn: !input.gateOnly && input.aiEnabled && p.base.config.ai,
		forced: !!input.force || (!!st?.forceLabel && !!w.forceLabelLive),
		planDigest: p.plan.digest,
	};
}

/**
 * A model this review needs is unavailable for longer than an in-process wait. Don't hold the slot and a
 * "Reviewing…" check for it: fail the check saying which model and until when, keep what was finished
 * (src/durable/carry.ts), and queue a re-review of the same head for that time. After `MAX_MODEL_RETRIES` such
 * stops, ask for a manual one. Only one re-review is ever scheduled per PR: its token lives on the PR state, and any
 * review that reads code clears it when it starts.
 */
async function stopForModel(
	runtime: AnyRuntime,
	input: ReviewInput,
	phase: Phase,
	e: RetryLater,
	context: Context,
): Promise<void> {
	const s = services();
	const retries = input.retry ?? 0;
	const d = decideUnavailable(e, { policy: "fail", retries });
	const sha = input.headSha.slice(0, 7);
	const again = d.kind === "fail";
	s.log.warn(
		{ pr: input.pr, phase, task: runtime.taskId, model: e.model, retryAt: new Date(e.retryAt).toISOString(), retries },
		again ? "model unavailable; review stops and requeues" : "model unavailable; review gives up",
	);
	const w = await work(runtime, context).catch(() => undefined);
	const p = w?.prepared;
	const st = await runtime.snapshot(PrStateDoc, input.pr, context).catch(() => undefined);
	const scope = w && p ? carryScope(input, w, p, st) : undefined;
	const carried =
		again && p
			? await collect(
					runtime,
					{
						stageOutput: async (name) =>
							(await runtime.snapshot(WorkDoc, runtime.taskId, `stage:${name}`, context))?.json,
					},
					context,
				)
			: undefined;
	await failReview(runtime, input, phase, context, {
		title: "Bumblebee paused: a model is unavailable",
		summary: again
			? `${d.note}.\n\nBumblebee re-reviews \`${sha}\` automatically after ${clockTime(d.retryAt)} (retry ${retries + 1} of ${MAX_MODEL_RETRIES}), reusing what this review finished. Commenting \`@bumblebee review\` re-reviews sooner.`
			: `${d.note}.\n\nBumblebee stopped after ${MAX_MODEL_RETRIES} retries. Comment \`@bumblebee review\` to try again.`,
		withdrawal: `Bumblebee withdrew its auto-approval: the review of \`${sha}\` is waiting for a model.`,
		error: `${phase}: ${redactSecrets(e.message).slice(0, 1000)}`,
		...(again
			? {
					andThen: async (tx: Tx) => {
						// the PR moved on while this review stopped (push, close, draft): its next review isn't this one's
						const cur = await tx.doc(PrStateDoc, input.pr, { installationId: input.installationId });
						const current =
							!cur.closed &&
							!cur.draft &&
							cur.generation === input.generation &&
							cur.epoch === input.epoch &&
							cur.headSha === input.headSha;
						if (!current) return;
						if (scope && carried) await save(tx, input.pr, scope, carried);
						const token = String(runtime.taskId);
						cur.requeue = { token };
						const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
						await tx.createTask(
							ReviewRequeueTask,
							{
								pr: input.pr,
								generation: input.generation,
								epoch: input.epoch,
								headSha: input.headSha,
								at: d.retryAt,
								token,
								pending: {
									generation: input.generation,
									reason: input.reason,
									priority: false,
									full: input.full,
									aiEnabled: input.aiEnabled,
									...(input.force ? { force: input.force } : {}),
									retry: retries + 1,
								},
							},
							{ ownership: { kind: "conversation" }, conversationId: conv.id },
						);
					},
				}
			: {}),
	});
}

export const ReviewTask = defineTask<ReviewInput, Checkpoint, ReviewResult>({
	name: "bb.review",
	version: 1,
	initial: () => ({ phase: "debounce" }),
	phases: {
		debounce: guarded("debounce", async (task, runtime, context) => {
			const s = services();
			const ms = task.input.reason === "push" || s.config.pipeline.debounceAll ? s.settings.debounceMs : 0;
			if (ms > 0) {
				await runtime.sleepUntil(Date.now() + ms, { phase: "prepare" }, context);
				return;
			}
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "prepare" } }), context);
		}),

		prepare: guarded("prepare", async (task, runtime, context) => {
			const s = services();
			const input = task.input;
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			const { owner, repo, number } = parsePrKey(input.pr);
			const gh = s.github(input.installationId);
			const st = await runtime.snapshot(PrStateDoc, input.pr, context);
			const pull = await gh.pull(owner, repo, number);
			if (pull.headSha !== input.headSha) {
				s.log.info({ pr: input.pr, want: input.headSha, have: pull.headSha }, "head moved; superseded");
				return finishSuperseded(runtime, input, context); // stale: a newer push is coming
			}
			// the force-review label is live state: it counts only while it is on the PR now. A removal the webhook missed
			// (or that overtook the add's permission lookup) clears the stored label here
			const forceLabelLive = !!st?.forceLabel && !!pull.labels?.includes(FORCE_LABEL);
			if (st?.forceLabel && !forceLabelLive) {
				s.log.info({ pr: input.pr, by: st.forceLabel.by }, "force-review label no longer on the PR; cleared");
				await runtime.commit(async (tx: Tx) => {
					const cur = await tx.doc(PrStateDoc, input.pr, { installationId: input.installationId });
					if (cur.forceLabel?.at === st.forceLabel?.at) cur.forceLabel = null;
				}, context);
			}
			const token = await gh.token();
			const preCarry = await loadSubagentsForHead(
				runtime,
				input.pr,
				{ generation: input.generation, headSha: input.headSha },
				context,
			);
			const prepared = await use(runtime.taskId, preCarry, () =>
				prepare({
					source: {
						kind: "pr",
						repo: `${owner}/${repo}`,
						cloneUrl: pull.cloneUrl,
						number,
						generation: input.generation,
						headSha: input.headSha,
						baseSha: input.baseSha,
						baseRef: input.baseRef,
						...(pull.defaultBranch ? { defaultBranch: pull.defaultBranch } : {}),
						...(token ? { token } : {}),
					},
					lastReviewedSha: st?.lastReviewedSha ?? null,
					full: input.full,
					...(st?.unreadPaths?.length ? { unreadPaths: st.unreadPaths } : {}),
					workspace: s.workspace,
					atlasDir: s.config.paths.atlas,
					planSettings: planSettings(s.config.pipeline),
					...(input.aiEnabled && !input.gateOnly
						? {
								semanticGroup: (worktree, concerns) =>
									makeSemanticGrouper(
										runtime,
										{ key: `pr-${input.generation}-${input.headSha.slice(0, 8)}`, worktree, title: st?.title ?? "" },
										context,
									)(concerns),
							}
						: {}),
				}),
			);
			const pub = publisherFor(runtime, input, context);
			const checkRunId = prepared.base.config.enabled
				? await pub.ensureCheck(
						input.headSha,
						runKeyFor(runtime, input),
						"Reviewing…",
						`Bumblebee is reviewing \`${input.headSha.slice(0, 7)}\`.`,
					)
				: null;
			// an approval of an earlier commit (or of this one, when Bumblebee is now disabled here) must not stand through
			// a review that may take a while: withdraw it now, and approve again at publish if this head qualifies
			await syncApprovalSafely(pub, s.log, runtime.signal, input, {
				approve: false,
				onlyStale: prepared.base.config.enabled,
				body: prepared.base.config.enabled
					? `Bumblebee withdrew its auto-approval: new commits (\`${input.headSha.slice(0, 7)}\`) are under review.`
					: "Bumblebee withdrew its auto-approval: Bumblebee is disabled for this repository.",
			});
			if (!prepared.base.config.enabled) {
				try {
					await pub.upsertDescription("", `disabled.${input.generation}`, { expectedHeadSha: input.headSha });
				} catch (e: unknown) {
					if (runtime.signal.aborted) throw e;
					s.log.warn(
						{ pr: input.pr, err: redactSecrets(errorMessage(e)) },
						"PR description cleanup failed (non-blocking)",
					);
				}
				await saveWork(runtime, context, "finish", (w) => {
					w.prepared = prepared;
					w.conclusion = "disabled";
				});
				return;
			}
			await saveWork(runtime, context, "scan", (w) => {
				w.prepared = prepared;
				w.checkRunId = checkRunId;
				w.startedAt ??= Date.now();
				w.forceLabelLive = forceLabelLive;
			});
		}),

		scan: guarded("scan", async (task, runtime, context) => {
			if (await superseded(runtime, task.input, context)) return finishSuperseded(runtime, task.input, context);
			const { prepared } = await requireWork(runtime, context);
			const scans = await scan(prepared, services().scanners, scratchFor(prepared.worktree, "scan"), runtime.signal);
			await saveWork(runtime, context, "ai", (x) => {
				x.scans = scans;
			});
		}),

		ai: guarded("ai", async (task, runtime, context) => {
			if (await superseded(runtime, task.input, context)) return finishSuperseded(runtime, task.input, context);
			const { w, prepared: p } = await requireWork(runtime, context);
			const input = task.input;
			const st = await runtime.snapshot(PrStateDoc, input.pr, context);
			// a writer forced it: `--force` for this head, or the force-review label while it stays
			const forcedBy = input.force
				? { by: input.force, via: "command" as const }
				: st?.forceLabel && w.forceLabelLive
					? { by: st.forceLabel.by, via: "label" as const }
					: undefined;
			const aiOn = !input.gateOnly && input.aiEnabled && p.base.config.ai;
			// Never pass Bumblebee's own description block back to reviewers as author-stated PR intent.
			const authorBody = stripDescriptionBlock(st?.body ?? "");
			const pr = { title: st?.title ?? "", body: authorBody };
			// a re-review gets back what the rate-limited review it replaces finished (same code, policy and scope)
			const carried = input.retry ? await load(runtime, input.pr, carryScope(input, w, p, st), context) : undefined;
			const changedSet = new Set(p.changedPaths);
			const ovDoc = await runtime.snapshot(OverviewDoc, input.pr, context);
			const prevOv = ovDoc?.overview ?? null;
			/** Per-path hunter summaries: the stored ones still in the PR, updated by this run's hunter. */
			const summariesWith = (hunted: HuntOutcome | null) => {
				const out: Record<string, string> = {};
				for (const [path, sum] of Object.entries(ovDoc?.unitSummariesByPath ?? {}))
					if (changedSet.has(path)) out[path] = sum;
				for (const u of hunted?.unitSummaries ?? [])
					for (const path of u.paths) if (changedSet.has(path)) out[path] = u.summary;
				return out;
			};
			const r = await use(runtime.taskId, carried, () =>
				runStages(
					runtime,
					{
						prepared: p,
						scans: w.scans ?? [],
						pr,
						aiOn,
						aiOffReason: st?.authorIsBot
							? "AI review skipped for bot PR"
							: !p.base.config.ai
								? "AI review disabled in repo config"
								: "AI review disabled",
						forced: !!forcedBy,
						memo: (name, run, accept) => stage(runtime, name, context, run, carried?.stages, accept),
						recheck: (stage1Findings) => recheckLedger(runtime, input, p, pr, st, stage1Findings, context),
						describe: (pool, hunted) =>
							describeOverview(runtime, input.reason, p, pr, prevOv, summariesWith(hunted), pool, context),
					},
					context,
				),
			);
			const mergedSummaries = summariesWith(r.hunted);
			// the same for stage-1 topics: a push that reads a few files keeps the other files' topics
			const mergedTopics: Record<string, string> = {};
			for (const [path, t] of Object.entries(ovDoc?.topicsByPath ?? {}))
				if (changedSet.has(path)) mergedTopics[path] = t;
			for (const t of r.hunted?.topics ?? [])
				for (const path of t.paths) if (changedSet.has(path)) mergedTopics[path] = t.topic;
			// a gate-only re-run keeps the AI coverage of the review it re-gates
			const aiCoverage =
				input.gateOnly && st?.aiCoverage?.sha === p.headSha
					? { full: st.aiCoverage.full, reasons: st.aiCoverage.reasons }
					: r.aiCoverage;
			const nextOverview =
				input.gateOnly && prevOv
					? pruneOverviewPaths(prevOv, changedSet)
					: (r.describe?.overview ?? (prevOv ? pruneOverviewPaths(prevOv, changedSet) : null));
			const overviewStale =
				!input.gateOnly &&
				!!prevOv &&
				(!nextOverview || (nextOverview.sha !== p.headSha && r.describe?.status !== "unchanged"));
			const tooLarge = p.plan.size === "tooLarge";
			await saveWork(runtime, context, "publish", (x) => {
				x.ai = r.ai;
				x.checks = r.checks;
				x.design = r.design;
				x.funnel = r.funnel;
				x.recheck = r.recheck;
				x.describe = r.describe;
				x.overview = nextOverview;
				x.overviewStale = overviewStale;
				x.unitSummariesByPath = mergedSummaries;
				x.topicsByPath = mergedTopics;
				x.aiCoverage = { sha: p.headSha, full: aiCoverage.full, reasons: [...aiCoverage.reasons] };
				x.size = { kind: r.size, ...(forcedBy && tooLarge ? { forcedBy } : {}) };
				x.coverage = r.coverage;
			});
		}),

		publish: guarded("publish", async (task, runtime, context) => {
			const input = task.input;
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			const s = services();
			const { w, prepared: p } = await requireWork(runtime, context);
			const scans = w.scans ?? [];
			const ledgerDoc = await runtime.snapshot(LedgerDoc, input.pr, context);
			const ledger: Record<string, LedgerEntry> = { ...ledgerDoc?.entries };

			const aiCoverage: ConfidenceCoverage = w.aiCoverage
				? { full: w.aiCoverage.full, reasons: w.aiCoverage.reasons }
				: { full: false, reasons: ["AI coverage unknown"] };
			// gate + placed findings (src/review/assess.ts); the ledger and confidence follow once comments are posted
			const verdictOf = assess({
				prepared: p,
				scans,
				ai: w.ai,
				checks: w.checks,
				design: w.design,
				funnel: w.funnel,
				...(w.coverage ? { coverage: w.coverage } : {}),
				...(w.recheck !== undefined ? { recheck: w.recheck } : {}),
				// a gate-only re-run has no hunter of its own: the stored topics stand
				topics: topicsOf(
					w.topicsByPath ?? (await runtime.snapshot(OverviewDoc, input.pr, context))?.topicsByPath ?? {},
				),
				aiCoverage,
				ledger,
			});
			const { gate, agg } = verdictOf;

			// publish: inline comments → threads → resolve fixed → summary → check → PR description (non-blocking)
			const pub = publisherFor(runtime, input, context);
			const runId = `${input.generation}.${runtime.taskId}`;
			const comments = await prepareInlineComments(p, agg.inline, runId);
			const { posted, rejected } = comments.length
				? await pub.postComments(
						input.headSha,
						comments,
						`🐝 Bumblebee found ${comments.length} new issue(s) in \`${input.headSha.slice(0, 7)}\`.`,
					)
				: { posted: new Map<string, number>(), rejected: [] as string[][] };
			const rejectedFps = new Set(rejected.flat());

			// shared PR state (threads, sticky summary) must not be edited for an outdated head: recheck after the
			// inline review (its commit SHA protects only the comments)
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			const { owner, repo, number } = parsePrKey(input.pr);
			const gh = s.github(input.installationId);
			const st = await runtime.snapshot(PrStateDoc, input.pr, context);
			// threads are needed to resolve fixed findings, leave writer-resolved threads out of "Fix before merge",
			// and score thread resolutions accurately in confidence
			const needThreads = posted.size > 0 || agg.fixed.length > 0;
			const hasOpenOrUnknown = Object.values(ledger).some((e) => e.status === "open" || e.status === "unknown");
			let threadsUnavailable = false;
			const threads = needThreads
				? await gh.reviewThreads(owner, repo, number)
				: hasOpenOrUnknown
					? await gh.reviewThreads(owner, repo, number).catch(() => {
							threadsUnavailable = true;
							return [];
						})
					: [];
			const threadByComment = new Map(threads.map((t) => [t.firstCommentId, t]));

			const {
				nextLedger,
				fixedNow,
				possiblyFixed,
				resolveTargets,
				fixedNoteTargets,
				writerLogins,
				confidence,
				humanTriggers,
				funnel: fsum,
			} = await verdictOf.settle({
				posted,
				rejectedFps,
				threadByComment,
				botLogin: s.botLogin,
				writers: (next) =>
					resolveWriters(gh, owner, repo, st?.author ?? "", s.botLogin, [
						...threads.filter((t) => t.isResolved).map((t) => t.resolvedBy ?? ""),
						...Object.values(next).flatMap((e) => [e.resolvedBy ?? "", e.suppressedBy ?? ""]),
					]),
			});
			for (const r of resolveTargets) await pub.resolveFixed(r.fp, r.commentId, r.threadId, input.headSha);
			for (const r of fixedNoteTargets) await pub.noteFixed(r.fp, r.commentId, r.threadId, input.headSha);
			const writerResolvedComments = new Set(
				threads
					.filter((t) => t.isResolved && !!t.resolvedBy && writerLogins.has(t.resolvedBy))
					.map((t) => t.firstCommentId),
			);
			const resolvedComments = new Set(threads.filter((t) => t.isResolved).map((t) => t.firstCommentId));
			const codeownerRules = p.base.codeowners ? parseCodeowners(p.base.codeowners) : [];

			const autoApproveOn = p.base.config.confidence.autoApprove;
			const approval = await autoApproval(gh, s.log, runtime.signal, {
				owner,
				repo,
				number,
				enabled: autoApproveOn,
				gate,
				confidence,
				prepared: p,
				codeownerRules,
				failedChecks: w.checks?.failed ?? [],
				headSha: input.headSha,
				authorIsBot: !!st?.authorIsBot,
				botLogin: s.botLogin,
			});

			const reviewedShas = [...(st?.lastReviewedSha ? [st.lastReviewedSha] : []), input.headSha];
			const tokens = (w.ai?.tokens ?? 0) + (w.checks?.tokens ?? 0);
			const usd = (w.ai?.usd ?? 0) + (w.checks?.usd ?? 0);
			const sizeNote = sizeNoteFor(w, p, usd);
			const { summary, checkText } = renderSummary({
				runId,
				headSha: input.headSha,
				pr: { owner, repo, number },
				resolvedComments,
				writerResolvedComments,
				gate,
				scans,
				posted: posted.size,
				openEntries: Object.values(nextLedger).filter((e) => e.status === "open"),
				fixedNow,
				possiblyFixed,
				ai: {
					status: w.ai?.status ?? "skipped",
					...(w.ai?.detail ? { detail: w.ai.detail } : {}),
					reviewers: w.ai?.reviewers ?? 0,
					findings: w.ai?.findings.length ?? 0,
				},
				...(w.design
					? {
							design: {
								status: w.design.status,
								...(w.design.markdown ? { markdown: w.design.markdown } : {}),
								...(w.design.detail ? { detail: w.design.detail } : {}),
							},
						}
					: {}),
				...(w.checks ? { checks: { ran: w.checks.ran, failed: w.checks.failed } } : {}),
				...(w.coverage?.gaps.length ? { gaps: w.coverage.gaps } : {}),
				...(fsum ? { funnel: fsum } : {}),
				confidence,
				showConfidence: p.base.config.confidence.show,
				...(autoApproveOn ? { autoApprove: approval } : {}),
				humanTriggers,
				...(w.recheck
					? {
							recheck: {
								checked: w.recheck.checked,
								fixed: w.recheck.fixed,
								stillOpen: w.recheck.stillOpen,
								status: w.recheck.status,
								...(w.recheck.detail ? { detail: w.recheck.detail } : {}),
							},
						}
					: {}),
				...(w.describe
					? {
							describe: {
								status: w.describe.status,
								...(w.describe.mode ? { mode: w.describe.mode } : {}),
								...(w.describe.detail ? { detail: w.describe.detail } : {}),
							},
						}
					: {}),
				...(threadsUnavailable ? { threadsUnavailable: true } : {}),
				...(p.plan.stackNudge ? { stackNudge: p.plan.stackNudge } : {}),
				...(sizeNote ? { size: sizeNote } : {}),
				...(p.plan.areas.length > 1
					? { areas: p.plan.areas.map((a) => ({ name: a.name, files: a.paths.length, lines: a.lines })) }
					: {}),
				...(p.plan.skipped.length || p.plan.excluded.length
					? { skippedFiles: [...p.plan.skipped, ...p.plan.excluded] }
					: {}),
				...(tokens > 0
					? { cost: { tokens, usd, models: w.ai?.models ?? [], fallbackUsed: !!w.ai?.fallbackUsed } }
					: {}),
				configErrors: p.base.configErrors,
				reviewedShas,
			});
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			const summaryCommentId = await pub.upsertSummary(summary, `final.${input.generation}`);
			const check = renderCheck(gate, scans, checkText);
			if (w.checkRunId) await pub.completeCheck(w.checkRunId, gate.conclusion, check.title, check.summary, check.text);

			// Update bounded PR description AFTER completing the Check Run, catching non-abort errors so a PATCH failure
			// never fails the merge gate.
			try {
				if (!(await superseded(runtime, input, context))) {
					if (p.base.config.description.enabled) {
						const blockingSet = new Set(gate.blocking.map((b) => b.fp));
						const stillOpenAtHead = (e: LedgerEntry) =>
							e.recheck?.sha === input.headSha && e.recheck.status === "confirmed";
						const openFixEntries = Object.values(nextLedger).filter(
							(e) =>
								e.status === "open" &&
								(countsTowardMerge(e) || blockingSet.has(e.fp)) &&
								!(
									e.commentId !== null &&
									!blockingSet.has(e.fp) &&
									resolvedComments.has(e.commentId) &&
									(writerResolvedComments.has(e.commentId) || !stillOpenAtHead(e))
								),
						);
						const overviewSkippedReason =
							w.size?.kind === "refused"
								? "Branch overview skipped because this PR exceeds the automatic AI review ceiling"
								: !input.aiEnabled
									? st?.authorIsBot
										? "Branch overview skipped (bot PR)"
										: "Branch overview skipped (AI disabled)"
									: !p.base.config.ai
										? "Branch overview skipped (AI disabled in repo config)"
										: w.describe?.status === "failed" && !w.overview
											? "Branch overview unavailable (narrator failed)"
											: undefined;
						const desc = renderDescription({
							runId,
							headSha: input.headSha,
							pr: { owner, repo, number },
							summaryCommentId,
							overview: w.overview ?? null,
							overviewStale: !!w.overviewStale,
							...(overviewSkippedReason ? { overviewSkippedReason } : {}),
							openFixEntries,
							humanTriggers,
							humanReviewEnabled: p.base.config.description.humanReview,
							diagramEnabled: p.base.config.description.diagram,
							confidence,
							showConfidence: p.base.config.confidence.show,
						});
						await pub.upsertDescription(desc.block, `final.${input.generation}`, {
							expectedHeadSha: input.headSha,
							shrink: desc.shrink,
						});
					} else {
						await pub.upsertDescription("", `final.${input.generation}`, {
							expectedHeadSha: input.headSha,
						});
					}
				}
			} catch (e: unknown) {
				if (runtime.signal.aborted) throw e;
				s.log.warn(
					{ pr: input.pr, err: redactSecrets(errorMessage(e)) },
					"PR description update failed (non-blocking)",
				);
			}

			// Auto-approval AFTER the Check Run and description, non-fatal like the description. Runs even when the repo
			// has it off, so turning it off (or any later ineligible run) withdraws a standing Bumblebee approval.
			if (!(await superseded(runtime, input, context)))
				await syncApprovalSafely(pub, s.log, runtime.signal, input, {
					approve: approval.approve,
					expectedBaseRef: input.baseRef,
					body: approval.approve
						? `Auto-approved by Bumblebee: Merge Confidence 5/5 on \`${input.headSha.slice(0, 7)}\` with full AI review coverage, a passing merge gate, and no unmet human-review triggers.`
						: `Bumblebee withdrew its auto-approval at \`${input.headSha.slice(0, 7)}\`: ${approval.reasons.join("; ")}.`,
				});

			await runtime.commit(async (tx: Tx) => {
				// merge into the CURRENT ledger: a waiver/suppression recorded by a reply while we were publishing
				// wins over our snapshot (the waiver's own gate re-run then reflects it)
				const ledgerDraft = await tx.doc(LedgerDoc, input.pr, null);
				ledgerDraft.entries = mergeConcurrentLedger(ledgerDraft.entries, ledger, nextLedger);
				const wd = await tx.doc(WorkDoc, runtime.taskId, "w", null);
				const ww = JSON.parse(wd.json) as Work;
				ww.conclusion = gate.conclusion;
				ww.posted = posted.size;
				// paths no reviewer read are carried into the next incremental review (read whole, from the merge base),
				// instead of holding lastReviewedSha back and re-reviewing the whole PR on every push
				ww.unread = w.coverage?.unread ?? [];
				wd.json = JSON.stringify(ww);
				return { status: "running", checkpoint: { phase: "finish" } };
			}, context);
		}),

		finish: guarded("finish", async (task, runtime, context) => {
			const input = task.input;
			const w = await work(runtime, context);
			const s = services();
			if (w?.prepared)
				await s.workspace.remove({ mirror: w.prepared.mirror, worktree: w.prepared.worktree }).catch(() => undefined);
			await runtime.commit(async (tx: Tx) => {
				const st = await tx.doc(PrStateDoc, input.pr, { installationId: input.installationId });
				// compare-and-set: only the current generation advances lastReviewedSha
				if (
					st.generation === input.generation &&
					st.epoch === input.epoch &&
					w?.conclusion &&
					w.conclusion !== "disabled"
				) {
					st.lastReviewedSha = input.headSha;
					st.unreadPaths = w?.unread ?? [];
					if (w.aiCoverage) st.aiCoverage = w.aiCoverage;
					if (w.overview || w.unitSummariesByPath !== undefined || w.topicsByPath !== undefined) {
						const ov = await tx.doc(OverviewDoc, input.pr, null);
						if (w.overview) ov.overview = w.overview;
						if (w.unitSummariesByPath !== undefined) ov.unitSummariesByPath = w.unitSummariesByPath;
						if (w.topicsByPath !== undefined) ov.topicsByPath = w.topicsByPath;
					}
				}
				// a finished review used up (or outdated) what a rate-limited one left for it
				if (input.retry) await clearCarry(tx, input.pr);
				await release(tx, input.pr, runtime.taskId);
				return {
					status: "terminal",
					outcome: { status: "completed", result: { conclusion: w?.conclusion ?? "unknown", posted: w?.posted ?? 0 } },
				};
			}, context);
		}),
	},

	abort: async (task, runtime, context) => {
		await cancelCheckBestEffort(runtime, task.input, context);
		try {
			await runtime.commit(async (tx: Tx) => {
				await release(tx, task.input.pr, runtime.taskId);
				return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
			}, context);
		} catch (e: unknown) {
			try {
				services().log.error(
					{ pr: task.input.pr, task: runtime.taskId, err: serializeError(e) },
					"review abort commit failed",
				);
			} catch {
				/* no logger */
			}
			// Rethrow so pi-durable reports task_faulted once through harness.onReport without double-capturing.
			throw e;
		}
	},
});

/** Stage 2's recheck of the PR's open and unknown ledger entries (needs the PR's threads and writers). */
async function recheckLedger(
	runtime: AnyRuntime,
	input: ReviewInput,
	p: Prepared,
	pr: { title: string; body: string },
	st: PrState | undefined,
	stage1Findings: readonly Finding[],
	context: Context,
): Promise<RecheckOutcome> {
	const s = services();
	const ledgerDoc = await runtime.snapshot(LedgerDoc, input.pr, context);
	const entries = ledgerDoc?.entries ?? {};
	const { owner, repo, number } = parsePrKey(input.pr);
	const gh = s.github(input.installationId);
	const threads = Object.keys(entries).length ? await gh.reviewThreads(owner, repo, number).catch(() => []) : [];
	const threadByComment = new Map(threads.map((t) => [t.firstCommentId, t]));
	const threadFirstBody = new Map(threads.map((t) => [t.firstCommentId, t.firstBody]));
	const writerLogins = await resolveWriters(
		gh,
		owner,
		repo,
		st?.author ?? "",
		s.botLogin,
		threads.map((t) => t.resolvedBy ?? ""),
	);
	const graph = await graphFor(p.mirror, p.headSha, p.repo, s.config.paths.atlas).catch(() => undefined);
	const relatedPaths = new Set<string>();
	if (graph) {
		for (const dp of p.deltaPaths) {
			for (const dep of graph.imports[dp] ?? []) relatedPaths.add(dep);
			for (const caller of graph.importedBy[dp] ?? []) relatedPaths.add(caller);
		}
	}
	const candidates = selectRecheckCandidates({
		ledger: entries,
		headSha: p.headSha,
		deltaPaths: new Set(p.deltaPaths),
		prPaths: new Set(p.changedPaths),
		revertedPaths: new Set(p.revertedPaths ?? []),
		stage1Findings,
		threadByComment,
		writerLogins,
		relatedPaths,
	});
	const candidatePaths = [...new Set(candidates.map((c) => c.path))];
	const [repoPaths, callers] =
		candidatePaths.length > 0
			? await Promise.all([
					listRepoPaths(p.mirror, p.headSha, p.base.config.exclude),
					buildCallerIndex({
						focusPaths: candidatePaths,
						mirror: p.mirror,
						headSha: p.headSha,
						worktree: p.worktree,
						...(graph ? { graph } : {}),
						exclude: p.base.config.exclude,
						skipped: new Set(p.plan.skipped),
						maxChars: 6_000,
					}).catch(() => ""),
				])
			: ([[], ""] as const);
	const repoTree = candidatePaths.length > 0 ? formatRepoTree(repoPaths, candidatePaths, 6_000) : "";
	return recheckOpenFindings(
		runtime,
		{
			key: `recheck-${p.headSha.slice(0, 8)}`,
			headSha: p.headSha,
			candidates,
			threadFirstBody,
			diffFor: (fromSha, paths) => prDiff(p.mirror, fromSha, p.headSha, paths),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(repoTree ? { repoTree } : {}),
			...(callers ? { callers } : {}),
		},
		context,
	);
}

/** Stage 3's branch-overview narrator: a fresh overview, or an update of the PR's last one. */
async function describeOverview(
	runtime: AnyRuntime,
	reason: ReviewReason,
	p: Prepared,
	pr: { title: string; body: string },
	prevOv: StoredOverview | null,
	unitSummariesByPath: Record<string, string>,
	pool: readonly Finding[],
	context: Context,
): Promise<DescribeOutcome> {
	const changedSet = new Set(p.changedPaths);
	const prevIsAncestor = prevOv ? await isAncestor(p.mirror, prevOv.sha, p.headSha).catch(() => false) : false;
	let filesAddedOrRemoved = false;
	let deltaLines = p.plan.totalLines;
	let rawDeltaFromOv = p.deltaPaths;
	if (prevOv && prevIsAncestor) {
		const prevPaths = new Set(await changedPathsOf(p.mirror, prevOv.mergeBase, prevOv.sha).catch(() => []));
		filesAddedOrRemoved = prevPaths.size !== changedSet.size || p.changedPaths.some((path) => !prevPaths.has(path));
		const weights = await fileWeights(p.mirror, prevOv.sha, p.headSha).catch(() => []);
		deltaLines = weights.reduce((sum, x) => sum + x.added + x.deleted, 0);
		rawDeltaFromOv = await changedPathsOf(p.mirror, prevOv.sha, p.headSha).catch(() => p.deltaPaths);
	}
	const trueDeltaPaths = rawDeltaFromOv.filter((path) => !p.carriedPaths?.includes(path));
	const mode = chooseDescribeMode(prevOv, {
		baseSha: p.baseSha,
		mergeBase: p.mergeBase,
		reason,
		incremental: p.incremental,
		prevIsAncestor,
		filesAddedOrRemoved,
		trueDeltaPaths,
		deltaLines,
	});
	const codeownerRules = p.base.codeowners ? parseCodeowners(p.base.codeowners) : [];
	const detTriggers = deterministicHumanReview({
		changedPaths: p.changedPaths,
		coverage: { full: true, reasons: [] },
		humanPaths: p.base.config.description.humanPaths,
		respectCodeowners: p.base.config.description.respectCodeowners,
		codeownerRules,
	});
	const deterministicPaths = [...new Set(detTriggers.flatMap((t) => t.paths))];
	const existingFindings = pool
		.filter((f) => f.meta?.verify !== "refuted" && f.meta?.placement !== "merged")
		.map((f) => ({ path: f.path, title: f.title }));
	return describeBranch(
		runtime,
		{
			key: `describe-${p.headSha.slice(0, 8)}`,
			mode,
			prepared: p,
			title: pr.title,
			authorBody: pr.body,
			prevOverview: prevOv,
			unitSummariesByPath,
			existingFindings,
			deterministicPaths,
		},
		context,
	);
}

type RequeueInput = {
	pr: PrKey;
	generation: number;
	epoch: number;
	headSha: string;
	/** When the model is expected back. */
	at: number;
	/** Matches `PrState.requeue` while this is the PR's scheduled re-review. */
	token: string;
	/** The review to queue then (same scope as the one that stopped, one retry more). */
	pending: PendingReview;
};

/**
 * bb.review.requeue: the re-review a rate-limited review asked for. Sleeps until the model is back, then queues the
 * review, unless it's no longer the PR's scheduled re-review: the PR moved on (push, close, draft, reopen), or a
 * review that reads code started meanwhile (a command, a check re-run: it cleared the token). A gate-only run
 * (after a waiver) doesn't replace it: the re-review queues behind it, or takes the place of a queued one.
 */
export const ReviewRequeueTask = defineTask<RequeueInput, { phase: "sleep" } | { phase: "queue" }, string>({
	name: "bb.review.requeue",
	version: 1,
	initial: () => ({ phase: "sleep" }),
	phases: {
		sleep: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "queue" }, context),
		queue: (task, runtime, context) =>
			runtime.commit(async (tx: Tx) => {
				const { pr, generation, epoch, headSha, token, pending } = task.input;
				const st = await tx.doc(PrStateDoc, pr, { installationId: 0 });
				const current =
					!st.closed && !st.draft && st.generation === generation && st.epoch === epoch && st.headSha === headSha;
				const done = (result: string) => ({
					status: "terminal" as const,
					outcome: { status: "completed" as const, result },
				});
				if (!current || st.requeue?.token !== token) return done("not needed");
				st.requeue = null;
				// a queued review that reads code covers it; a queued gate-only run is covered by it (it gates too)
				if (st.pending && !st.pending.gateOnly) return done("not needed");
				st.pending = pending;
				const slots = await tx.doc(SlotsDoc);
				enqueueWaiting(slots, pr, pending.priority, Date.now());
				// behind an active gate-only run it waits in the queue; its release starts it
				await kick(tx, services().settings, ReviewTask, slots);
				return done("queued");
			}, context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** Hoisted helper with explicit return type so `ReviewTask`'s own initializer never hits TS7022. */
function release(tx: Tx, pr: PrKey, taskId: TaskId): Promise<void> {
	return releaseSlot(tx, pr, taskId, services().settings, ReviewTask);
}

/**
 * Best-effort cleanup for a superseded/aborted review: complete its Check Run as `cancelled` and drop its worktree.
 * Never throws: slot release must not depend on GitHub or the filesystem (a failure here would fault the task and
 * leak the slot; found by spikes/m1/webhooks.ts).
 */
async function cancelCheckBestEffort(runtime: AnyRuntime, input: ReviewInput, context: Context): Promise<void> {
	try {
		const s = services();
		const w = await work(runtime, context).catch(() => undefined);
		const checkRunId = await checkRunIdFor(runtime, input, w, context);
		if (checkRunId) {
			const { owner, repo } = parsePrKey(input.pr);
			await s.github(input.installationId).updateCheckRun(owner, repo, checkRunId, {
				status: "completed",
				conclusion: "cancelled",
				title: "Superseded",
				summary: "A newer commit or event replaced this review.",
			});
		}
		if (w?.prepared) await s.workspace.remove({ mirror: w.prepared.mirror, worktree: w.prepared.worktree });
	} catch (e) {
		try {
			services().log.warn({ pr: input.pr, err: errorMessage(e) }, "cleanup after supersede failed");
		} catch {
			/* no logger */
		}
	}
}

/**
 * This task's Check Run id: from WorkDoc, else from the outbox create intent (the check can exist before `prepare`
 * saved its id), else by external id on GitHub when the create intent is still pending.
 */
async function checkRunIdFor(
	runtime: AnyRuntime,
	input: ReviewInput,
	w: Work | undefined,
	context: Context,
): Promise<number | null> {
	if (w?.checkRunId) return w.checkRunId;
	const s = services();
	// the same keys the Publisher writes (outbox doc per run, run-unique external_id)
	const runKey = runKeyFor(runtime, input);
	const runId = runIdFor(runtime, input);
	const intent = (await runtime.snapshot(OutboxDoc, outboxKey(runKey, runId), context))?.intents["check.create"];
	if (!intent) return null;
	if (intent.state === "done")
		return isRecord(intent.result) && typeof intent.result.id === "number" ? intent.result.id : null;
	const { owner, repo } = parsePrKey(input.pr);
	const found = await s
		.github(input.installationId)
		.findCheckRun(owner, repo, input.headSha, checkExternalId(runKey, runId), "Bumblebee");
	return found?.id ?? null;
}

async function finishSuperseded(runtime: AnyRuntime, input: ReviewInput, context: Context): Promise<void> {
	await cancelCheckBestEffort(runtime, input, context);
	await runtime.commit(async (tx: Tx) => {
		await release(tx, input.pr, runtime.taskId);
		return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
	}, context);
}

/** Build GitHub review comments with head-file line slices so one-click suggestions are offered only when they fit. */
async function prepareInlineComments(p: Prepared, groups: readonly CommentGroup[], runId: string) {
	const blobs = new Map<string, Promise<string[] | undefined>>();
	const headLines = (path: string): Promise<string[] | undefined> => {
		let cached = blobs.get(path);
		if (!cached) {
			cached = showFile(p.mirror, p.headSha, path)
				.then((t) => t?.split("\n"))
				.catch(() => undefined);
			blobs.set(path, cached);
		}
		return cached;
	};
	return Promise.all(
		groups.map(async (g) => {
			const f = must(g.members[0], "comment group must have at least one member").finding;
			const text = f.suggestion?.trim() && (f.side ?? "RIGHT") === "RIGHT" ? await headLines(f.path) : undefined;
			const original = text?.slice(f.startLine - 1, f.endLine);
			return {
				fps: g.members.map((m) => m.fp),
				comment: toReviewComment(g.anchor, renderComment(g, runId, original?.length ? original : undefined)),
			};
		}),
	);
}

function sizeNoteFor(w: Work, p: Prepared, usd: number): SizeNote | undefined {
	const sk = w.size?.kind;
	if (sk !== "large" && sk !== "refused" && sk !== "forced") return undefined;
	return {
		kind: sk,
		units: p.plan.units.length,
		lines: p.plan.totalLines,
		estimate: sk === "forced" ? estimate(p.plan.units.length, readableFiles(p.plan.units), 1) : p.plan.estimate,
		...(p.plan.top ? { top: p.plan.top } : {}),
		...(p.plan.deletedShare !== undefined ? { deletedShare: p.plan.deletedShare } : {}),
		...(w.size?.forcedBy ? { forcedBy: w.size.forcedBy } : {}),
		...(sk === "forced" && w.startedAt ? { actual: { minutes: (Date.now() - w.startedAt) / 60_000, usd } } : {}),
		billed: false,
	};
}

const WRITE_PERMS = new Set(["admin", "maintain", "write"]);

/**
 * Decide auto-approval from fresh GitHub state (PR head/draft/fork, author permission, current reviews) and the whole
 * PR's paths (an incremental review only plans the delta; rename sources count as touched). Any read failure decides
 * "don't approve", so the caller withdraws rather than approves on missing data.
 */
async function autoApproval(
	gh: ReturnType<ReturnType<typeof services>["github"]>,
	log: ReturnType<typeof services>["log"],
	signal: AbortSignal,
	a: {
		owner: string;
		repo: string;
		number: number;
		enabled: boolean;
		gate: GateResult;
		confidence: ConfidenceResult;
		prepared: Prepared;
		codeownerRules: readonly CodeownerRule[];
		failedChecks: readonly string[];
		headSha: string;
		authorIsBot: boolean;
		botLogin: string;
	},
): Promise<ApprovalDecision> {
	if (!a.enabled) return { approve: false, reasons: ["auto-approval is off for this repo"] };
	try {
		const p = a.prepared;
		const cfg = p.base.config;
		const touched = await touchedPathsOf(p.mirror, p.mergeBase, a.headSha);
		const generated = await generatedByHeader(p.mirror, a.headSha, await fileWeights(p.mirror, p.mergeBase, a.headSha));
		const unreviewedPaths = [
			...new Set([
				...p.plan.skipped,
				...p.plan.excluded,
				...touched.filter((f) => isSkippable(f, (x) => matchesAny(x, cfg.exclude)) || generated.has(f)),
			]),
		];
		const humanTriggers = deterministicHumanReview({
			changedPaths: touched,
			coverage: a.confidence.coverage,
			humanPaths: cfg.description.humanPaths,
			respectCodeowners: cfg.description.respectCodeowners,
			codeownerRules: a.codeownerRules,
		});
		const [pull, reviews] = await Promise.all([
			gh.pull(a.owner, a.repo, a.number),
			gh.listReviews(a.owner, a.repo, a.number),
		]);
		const reviewers = [...new Set(reviews.filter((r) => r.state === "APPROVED").map((r) => r.user.toLowerCase()))];
		const [perm, ...reviewerPerms] = await Promise.all([
			pull.author ? gh.permission(a.owner, a.repo, pull.author) : Promise.resolve("none" as const),
			...reviewers.map((u) => gh.permission(a.owner, a.repo, u).catch(() => "none" as const)),
		]);
		return decideApproval({
			enabled: true,
			gate: a.gate,
			confidence: a.confidence,
			humanTriggers,
			unreviewedPaths,
			failedChecks: a.failedChecks,
			configErrors: p.base.configErrors,
			pull,
			headSha: a.headSha,
			authorIsBot: a.authorIsBot,
			authorCanWrite: WRITE_PERMS.has(perm),
			botLogin: a.botLogin,
			reviews,
			reviewerWriters: new Set(reviewers.filter((_, i) => WRITE_PERMS.has(reviewerPerms[i] ?? "none"))),
		});
	} catch (e: unknown) {
		if (signal.aborted) throw e;
		log.warn({ err: redactSecrets(errorMessage(e)) }, "auto-approval: couldn't read PR state");
		return { approve: false, reasons: ["couldn't read PR state from GitHub"] };
	}
}

/**
 * Sync Bumblebee's approval without failing the review: a failed approval is a warning, but a failed WITHDRAWAL leaves
 * an approval standing on a PR that no longer qualifies, so it is logged as an error and reported to Sentry.
 */
async function syncApprovalSafely(
	pub: Publisher,
	log: ReturnType<typeof services>["log"],
	signal: AbortSignal,
	input: ReviewInput,
	a: { approve: boolean; body: string; onlyStale?: boolean; expectedBaseRef?: string },
): Promise<void> {
	const loud = (detail: unknown) => {
		const msg = "auto-approval withdrawal failed: a Bumblebee approval may still stand";
		log.error({ pr: input.pr, headSha: input.headSha, err: redactSecrets(errorMessage(detail)) }, msg);
		captureError(toError(detail), {
			component: "task.review",
			level: "error",
			tags: { phase: "approval" },
			extra: { pr: input.pr },
		});
	};
	try {
		const r = await pub.syncApproval(a.approve, input.headSha, a.body, {
			...(a.onlyStale ? { onlyStale: true } : {}),
			...(a.expectedBaseRef !== undefined ? { expectedBaseRef: a.expectedBaseRef } : {}),
		});
		if (r.action === "unsupported" && !a.approve) loud("the GitHub port can't dismiss reviews");
		else if (r.action !== "none" && r.action !== "already_approved")
			log.info({ pr: input.pr, headSha: input.headSha, ...r }, "auto-approval synced");
	} catch (e: unknown) {
		if (signal.aborted) throw e;
		if (a.approve)
			log.warn({ pr: input.pr, err: redactSecrets(errorMessage(e)) }, "auto-approval failed (non-blocking)");
		else loud(e);
	}
}
async function resolveWriters(
	gh: ReturnType<ReturnType<typeof services>["github"]>,
	owner: string,
	repo: string,
	prAuthor: string,
	botLogin: string,
	logins: Iterable<string>,
): Promise<Set<string>> {
	const check = [...new Set(logins)].filter((u) => !!u && u !== prAuthor && u !== botLogin && !u.endsWith("[bot]"));
	const out = new Set<string>();
	await Promise.all(
		check.map(async (login) => {
			const perm = await gh.permission(owner, repo, login).catch(() => "none" as const);
			if (WRITE_PERMS.has(perm)) out.add(login);
		}),
	);
	return out;
}

/** Per-path topics as the batches they came from (paths sharing a topic together), in a fixed order. */
function topicsOf(byPath: Readonly<Record<string, string>>): PathTopic[] {
	const paths = new Map<string, string[]>();
	for (const [path, topic] of Object.entries(byPath).sort(([x], [y]) => x.localeCompare(y)))
		paths.set(topic, [...(paths.get(topic) ?? []), path]);
	return [...paths].map(([topic, ps]) => ({ topic, paths: ps }));
}
