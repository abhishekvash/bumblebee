/**
 * bb.review: debounce → prepare → scan → ai → gate+aggregate → publish → finish.
 * Every phase's output is stored in a task-scoped doc, so a restart resumes at the next phase.
 * Supersede: the router aborts this task; `abort` completes its Check Run as cancelled and releases the slot.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, defineTask, type Tx } from "@earendil-works/pi-durable";
import { RetryLater, settleAll } from "../../agents/subagent.ts";
import { matchesAny } from "../../config/repo-config.ts";
import { AnchorMap, toReviewComment } from "../../github/diff.ts";
import { checkExternalId, outboxKey, Publisher } from "../../github/outbox.ts";
import { type Aggregated, aggregate } from "../../review/aggregate.ts";
import { fingerprint, isDeterministic, originKey } from "../../review/finding.ts";
import {
	claimsFor,
	consolidateStage,
	type FunnelWork,
	finalizeFunnel,
	funnelOutcome,
	funnelSummary,
	huntStage,
	ocrStage,
	verifyStage,
} from "../../review/funnel.ts";
import { computeGate, type GateResult } from "../../review/gate.ts";
import {
	type AiOutcome,
	aiReview,
	type Prepared,
	prepare,
	runChecks,
	scan,
	scratchFor,
} from "../../review/pipeline.ts";
import { redactSecrets } from "../../review/redact.ts";
import { renderCheck, renderComment, renderSummary } from "../../review/render.ts";
import { ROOT, services } from "../../runtime.ts";
import type { ScanResult } from "../../scanners/types.ts";
import {
	LeadDoc,
	LedgerDoc,
	type LedgerEntry,
	OutboxDoc,
	type PrKey,
	PrStateDoc,
	parsePrKey,
	type ReviewReason,
} from "../docs.ts";
import { releaseSlot } from "../router.ts";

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
	checks: {
		findings: AiOutcome["findings"];
		ran: string[];
		failed: string[];
		/** Blocking checks that couldn't run: they fail the gate (fail closed). */
		failedBlocking?: { name: string; detail: string }[];
		tokens: number;
		usd: number;
		ranOrigins: string[];
		coverage?: Record<string, string[]>;
	} | null;
	design: {
		status: "done" | "skipped" | "degraded" | "failed" | "disabled";
		markdown?: string;
		detail?: string;
		findings: AiOutcome["findings"];
	} | null;
	funnel: FunnelWork | null;
	conclusion: string | null;
	posted: number;
	/** The AI review ran on this head (false: it failed). Only a covered head advances lastReviewedSha. */
	aiCovered?: boolean;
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

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
type RT = any;
async function work(runtime: RT, context: Context): Promise<Work | undefined> {
	const d = (await runtime.snapshot(WorkDoc, runtime.taskId, "w", context)) as { json: string } | undefined;
	return d ? (JSON.parse(d.json) as Work) : undefined;
}
async function saveWork(runtime: RT, context: Context, next: Phase, patch: (w: Work) => void): Promise<void> {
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
async function stage<T>(runtime: RT, name: string, context: Context, run: () => Promise<T>): Promise<T> {
	const d = (await runtime.snapshot(WorkDoc, runtime.taskId, `stage:${name}`, context)) as { json: string } | undefined;
	const prev = d ? (JSON.parse(d.json) as { done?: T }) : undefined;
	if (prev && "done" in prev) return prev.done as T;
	const out = await run();
	const status = (out as { status?: string } | null)?.status;
	if (out !== undefined && status !== "failed")
		await runtime.commit(async (tx: Tx) => {
			(await tx.doc(WorkDoc, runtime.taskId, `stage:${name}`, null)).json = JSON.stringify({ done: out ?? null });
			return undefined;
		}, context);
	return out;
}

async function superseded(runtime: RT, input: ReviewInput, context: Context): Promise<boolean> {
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
const runKeyFor = (runtime: RT, input: ReviewInput) => `${input.pr}:${input.generation}.${runtime.taskId}`;
const runIdFor = (runtime: RT, input: ReviewInput) => `${input.generation}.${runtime.taskId}`;

function publisherFor(runtime: RT, input: ReviewInput, context: Context): Publisher {
	const s = services();
	const { owner, repo, number } = parsePrKey(input.pr);
	const runKey = runKeyFor(runtime, input);
	return new Publisher({
		gh: s.dryRun ? dryRunPort(s) : s.github(input.installationId),
		owner,
		repo,
		number,
		runKey,
		runId: runIdFor(runtime, input),
		commit: (change, ctx) =>
			runtime.commit(async (tx: Tx) => {
				await change(tx);
				return undefined;
			}, ctx) as Promise<never>,
		snapshot: (key) => runtime.snapshot(OutboxDoc, key, context),
		context,
		botLogin: s.dryRun ? "*" : s.botLogin,
	});
}

// Dry run: reads go to the real repo via token port; writes are captured by the sink and echoed back on reads.
function dryRunPort(s: ReturnType<typeof services>) {
	const sink = s.dryRun!.sink;
	let id = 1000;
	const base = s.github(0);
	const comments: {
		id: number;
		body: string;
		user: string;
		inReplyTo: number | null;
		path: string;
		line: number | null;
	}[] = [];
	const issueComments: { id: number; body: string; user: string }[] = [];
	return {
		token: () => base.token(),
		pull: base.pull.bind(base),
		listOpenPulls: base.listOpenPulls.bind(base),
		permission: base.permission.bind(base),
		createReview: async (
			_o: string,
			_r: string,
			_n: number,
			a: { comments: { path: string; line: number; body: string }[] },
		) => {
			sink("review", a);
			for (const c of a.comments)
				comments.push({ id: id++, body: c.body, user: "*", inReplyTo: null, path: c.path, line: c.line });
			return { id: id++ };
		},
		listReviewComments: async () => comments,
		listReviews: async () => [],
		replyToComment: async (_o: string, _r: string, _n: number, c: number, b: string) => {
			sink("reply", { to: c, body: b });
			return { id: id++ };
		},
		listIssueComments: async () => issueComments,
		createIssueComment: async (_o: string, _r: string, _n: number, b: string) => {
			sink("summary", b);
			const c = { id: id++, body: b, user: "*" };
			issueComments.push(c);
			return { id: c.id };
		},
		updateIssueComment: async (_o: string, _r: string, i: number, b: string) => {
			sink("summary", b);
			const c = issueComments.find((x) => x.id === i);
			if (c) c.body = b;
		},
		addReaction: async () => undefined,
		reviewThreads: async () => [],
		resolveThread: async () => true,
		createCheckRun: async (_o: string, _r: string, a: unknown) => {
			sink("check.create", a);
			return { id: id++ };
		},
		updateCheckRun: async (_o: string, _r: string, _i: number, a: unknown) => sink("check.update", a),
		findCheckRun: async () => undefined,
	};
}

/**
 * Fault guard: a phase that throws would end the task `faulted` WITHOUT running finish/abort, leaking its slot and
 * leaving its Check Run in progress. Every phase runs through `guarded`, which on error records it, fails the check
 * as "infrastructure error" (fail closed), releases the slot, and ends the task `failed`. Aborts (supersede/close)
 * propagate untouched so the abort handler runs.
 */
function guarded<P extends Phase>(
	phase: P,
	fn: (task: { input: ReviewInput }, runtime: RT, context: Context) => Promise<void>,
) {
	return async (task: { input: ReviewInput }, runtime: RT, context: Context): Promise<void> => {
		try {
			await fn(task, runtime, context);
		} catch (e) {
			if (runtime.signal.aborted) throw e;
			// Model rate-limited (no cross-model fallback): sleep durably until it is free, then rerun this phase.
			// The review keeps its slot; work done earlier in the phase is memoized (subagent conversations by key).
			if (e instanceof RetryLater) {
				services().log.info(
					{ pr: task.input.pr, phase, retryAt: new Date(e.retryAt).toISOString() },
					"model busy; review waits",
				);
				await runtime.sleepUntil(e.retryAt + 5_000, { phase }, context);
				return;
			}
			// raw service/subprocess errors can carry credentials (e.g. git argv): redact before logging or storing,
			// and never publish them; the Check Run gets a fixed message with the phase and task id to correlate
			const message = redactSecrets(e instanceof Error ? e.message : String(e));
			try {
				services().log.error({ pr: task.input.pr, phase, task: runtime.taskId, err: message }, "review phase failed");
			} catch {
				/* no logger */
			}
			try {
				const s = services();
				const w = await work(runtime, context).catch(() => undefined);
				const { owner, repo, number } = parsePrKey(task.input.pr);
				const failed = {
					status: "completed" as const,
					conclusion: "failure",
					title: "Bumblebee hit an internal error",
					summary: `Phase \`${phase}\` failed (task ${runtime.taskId}; details are in the server log).\n\nRe-run the check or comment \`@bumblebee review\`.`,
				};
				if (!s.dryRun) {
					const gh = s.github(task.input.installationId);
					const checkRunId = await checkRunIdFor(runtime, task.input, w, context).catch(() => null);
					if (checkRunId) await gh.updateCheckRun(owner, repo, checkRunId, failed).catch(() => undefined);
					// failed before its check existed (e.g. in prepare): fail closed with a completed check of its own,
					// under this run's external_id so a retry of this path finds it instead of adding another
					else {
						const ext = checkExternalId(runKeyFor(runtime, task.input), runIdFor(runtime, task.input));
						if (!(await gh.findCheckRun(owner, repo, task.input.headSha, ext, "Bumblebee").catch(() => undefined)))
							await gh
								.createCheckRun(owner, repo, {
									headSha: task.input.headSha,
									externalId: ext,
									name: "Bumblebee",
									...failed,
								})
								.catch(() => undefined);
					}
					// the worktree path is deterministic: remove it even when `prepared` was never saved
					const name = `pr${number}-g${task.input.generation}`;
					await s.workspace
						.remove(
							w?.prepared
								? { mirror: w.prepared.mirror, worktree: w.prepared.worktree }
								: {
										mirror: s.workspace.mirrorPath(`${owner}/${repo}`),
										worktree: s.workspace.worktreePath(`${owner}/${repo}`, name),
									},
						)
						.catch(() => undefined);
				}
			} catch {
				/* best effort */
			}
			await runtime.commit(async (tx: Tx) => {
				await releaseSlot(tx, task.input.pr, runtime.taskId as number, services().settings);
				return {
					status: "terminal",
					outcome: { status: "failed", error: { message: `${phase}: ${message.slice(0, 1000)}` } },
				};
			}, context);
		}
	};
}

export const ReviewTask = defineTask<ReviewInput, Checkpoint, ReviewResult>({
	name: "bb.review",
	version: 1,
	initial: () => ({ phase: "debounce" }),
	phases: {
		debounce: async (task, runtime, context) => {
			const ms =
				task.input.reason === "push" || process.env.BB_DEBOUNCE_ALL === "1" ? services().settings.debounceMs : 0;
			if (ms > 0) return runtime.sleepUntil(Date.now() + ms, { phase: "prepare" }, context);
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "prepare" } }), context);
		},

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
			const token = s.dryRun ? await gh.token().catch(() => undefined) : await gh.token();
			const prepared = await prepare({
				fullName: `${owner}/${repo}`,
				cloneUrl: pull.cloneUrl,
				prNumber: number,
				headSha: input.headSha,
				baseSha: input.baseSha,
				baseRef: input.baseRef,
				...(pull.defaultBranch ? { defaultBranch: pull.defaultBranch } : {}),
				generation: input.generation,
				lastReviewedSha: st?.lastReviewedSha ?? null,
				full: input.full,
				...(token ? { token } : {}),
			});
			const pub = publisherFor(runtime, input, context);
			const checkRunId = prepared.base.config.enabled
				? await pub.ensureCheck(
						input.headSha,
						runKeyFor(runtime, input),
						"Reviewing…",
						`Bumblebee is reviewing \`${input.headSha.slice(0, 7)}\`.`,
					)
				: null;
			if (!prepared.base.config.enabled) {
				await saveWork(runtime, context, "finish", (w) => {
					w.prepared = prepared;
					w.conclusion = "disabled";
				});
				return;
			}
			await saveWork(runtime, context, "scan", (w) => {
				w.prepared = prepared;
				w.checkRunId = checkRunId;
			});
		}),

		scan: guarded("scan", async (task, runtime, context) => {
			if (await superseded(runtime, task.input, context)) return finishSuperseded(runtime, task.input, context);
			const w = (await work(runtime, context))!;
			const scans = await scan(w.prepared as Prepared, scratchFor(w.prepared!.worktree, "scan"), runtime.signal);
			await saveWork(runtime, context, "ai", (x) => {
				x.scans = scans;
			});
		}),

		ai: guarded("ai", async (task, runtime, context) => {
			if (await superseded(runtime, task.input, context)) return finishSuperseded(runtime, task.input, context);
			const w = (await work(runtime, context))!;
			const p = w.prepared as Prepared;
			const st = await runtime.snapshot(PrStateDoc, task.input.pr, context);
			const ledger = (await runtime.snapshot(LedgerDoc, task.input.pr, context))?.entries ?? {};
			const checksInput = {
				checks: p.base.checks,
				worktree: p.worktree,
				mirror: p.mirror,
				from: p.deltaFrom,
				head: p.headSha,
				// repo `exclude` applies to every check, not only blocking ones
				deltaPaths: p.deltaPaths.filter((f) => !matchesAny(f, p.base.config.exclude)),
				title: st?.title ?? "",
				body: st?.body ?? "",
				scratch: scratchFor(p.worktree, "checks"),
				astGrepBin: astGrepBin(),
				aiEnabled: task.input.aiEnabled && p.base.config.ai,
				// blocking checks look at the whole PR (not just the delta) and compare against the merge base
				prPaths: p.changedPaths.filter((f) => !matchesAny(f, p.base.config.exclude)),
				mergeBase: p.mergeBase,
				signal: runtime.signal,
			};
			if (p.base.config.pipeline === "funnel") {
				// stage 1 in parallel: native OCR (Sol), focused checks, design review, the blind Opus hunter;
				// scanners already ran in `scan`
				const aiOn = task.input.aiEnabled && p.base.config.ai;
				const pr = { title: st?.title ?? "", body: st?.body ?? "" };
				const [ocr, checks, design, hunted] = await settleAll([
					aiOn ? ocrStage(runtime, p, context) : Promise.resolve(null),
					stage(runtime, "checks", context, () => runChecks(runtime, checksInput, context)),
					stage(runtime, "design", context, () => runDesign(runtime, p, task.input, context)),
					aiOn ? stage(runtime, "hunt", context, () => huntStage(runtime, p, pr, context)) : Promise.resolve(null),
				]);
				// stage 2: the Opus verifier checks OCR, check and linter claims against the code
				const claims = claimsFor((w.scans ?? []) as ScanResult[], ocr, checks);
				const verified = aiOn
					? await stage(runtime, "verify", context, () => verifyStage(runtime, p, pr, claims, context))
					: null;
				const fw: FunnelWork = { verify: verified, hunt: hunted };
				// stage 3: the zoom-out pass over everything that survived, from every source
				if (aiOn) {
					const nonSecurity = ((w.scans ?? []) as ScanResult[])
						.filter((s) => !s.security)
						.flatMap((s) => s.findings)
						.filter((f) => f.meta?.preexisting !== true);
					const pool = finalizeFunnel(
						[...(ocr?.findings ?? []), ...(checks?.findings ?? []), ...(design?.findings ?? []), ...nonSecurity],
						fw,
					);
					fw.consolidate = await stage(runtime, "consolidate", context, () =>
						consolidateStage(runtime, p, pr, pool, context),
					);
				}
				await saveWork(runtime, context, "publish", (x) => {
					x.ai = { ...funnelOutcome(ocr, fw), findings: [...(ocr?.findings ?? [])] };
					x.checks = checks;
					x.design = design;
					x.funnel = fw;
				});
				return;
			}
			const [ai, checks] = await settleAll([
				stage(runtime, "ai", context, () =>
					aiReview(
						runtime,
						p,
						{ title: st?.title ?? "", body: st?.body ?? "", aiEnabled: task.input.aiEnabled },
						ledger,
						scratchFor(p.worktree, "ai"),
						context,
					),
				),
				stage(runtime, "checks", context, () => runChecks(runtime, checksInput, context)),
			]);
			if (ai.status === "done" && p.base.config.lead)
				await runLead(runtime, p, task.input, ai, ledger, st?.title ?? "", st?.body ?? "", context);
			const design = await stage(runtime, "design", context, () => runDesign(runtime, p, task.input, context));
			if (services().dryRun && ai.prompts) services().dryRun!.sink("prompts", ai.prompts);
			const { prompts: _p, ...aiStored } = ai;
			await saveWork(runtime, context, "publish", (x) => {
				x.ai = aiStored as AiOutcome;
				x.checks = checks;
				x.design = design;
			});
		}),

		publish: guarded("publish", async (task, runtime, context) => {
			const input = task.input;
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			const s = services();
			const w = (await work(runtime, context))!;
			const p = w.prepared as Prepared;
			const scans = (w.scans ?? []) as ScanResult[];
			const ledgerDoc = await runtime.snapshot(LedgerDoc, input.pr, context);
			const ledger: Record<string, LedgerEntry> = { ...(ledgerDoc?.entries ?? {}) };

			// 1. gate: complete scanner results, before any presentation filtering
			const gate: GateResult = computeGate(scans, ledger, {
				checkFindings: w.checks?.findings ?? [],
				failedChecks: w.checks?.failedBlocking ?? [],
			});

			// 2. presentation
			const anchors = AnchorMap.fromDiff(p.diff);
			const allFindings = finalizeFunnel(
				[
					...scans.flatMap((x) => x.findings),
					...(w.ai?.findings ?? []),
					...(w.checks?.findings ?? []),
					...(w.design?.findings ?? []),
				],
				w.funnel,
			);
			const agg: Aggregated = aggregate({
				findings: allFindings,
				anchors,
				ledger,
				minSeverity: p.base.config.minSeverity,
				completedScanners: new Set(scans.filter((x) => x.completion === "ok").map((x) => x.scanner)),
				scannerCoverage: new Map(scans.filter((x) => x.covered).map((x) => [x.scanner, new Set(x.covered)] as const)),
				deltaPaths: new Set(p.deltaPaths),
				prPaths: new Set(p.changedPaths),
				checkCoverage: new Map(Object.entries(w.checks?.coverage ?? {}).map(([k, v]) => [k, new Set(v)] as const)),
				reranOrigins: new Set([...(w.ai?.ranOrigins ?? []), ...(w.checks?.ranOrigins ?? [])]),
			});

			// 3. publish: inline comments → threads → resolve fixed → summary → check
			const pub = publisherFor(runtime, input, context);
			const runId = `${input.generation}.${runtime.taskId}`;
			// the head text of each suggestion's lines, so a suggestion is offered only when it fits them
			const { showFile } = await import("../../git/workspace.ts");
			const blobs = new Map<string, Promise<string[] | undefined>>();
			const headLines = (path: string) => {
				if (!blobs.has(path))
					blobs.set(
						path,
						showFile(p.mirror, p.headSha, path)
							.then((t) => t?.split("\n"))
							.catch(() => undefined),
					);
				return blobs.get(path)!;
			};
			const comments = await Promise.all(
				agg.inline.map(async (g) => {
					const f = g.members[0]!.finding;
					const text = f.suggestion?.trim() && (f.side ?? "RIGHT") === "RIGHT" ? await headLines(f.path) : undefined;
					const original = text?.slice(f.startLine - 1, f.endLine);
					return {
						fps: g.members.map((m) => m.fp),
						comment: toReviewComment(g.anchor, renderComment(g, runId, original?.length ? original : undefined)),
					};
				}),
			);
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
			const gh = s.dryRun ? null : s.github(input.installationId);
			// threads are needed to resolve fixed findings, and to leave threads the developer resolved out of "Fix before
			// merge" (any open finding with a comment); the latter is presentation only, so a failed read isn't fatal
			const needThreads = posted.size > 0 || agg.fixed.length > 0;
			const commented = Object.values(ledger).some((e) => e.status === "open" && e.commentId !== null);
			const threads = !gh
				? []
				: needThreads
					? await gh.reviewThreads(owner, repo, number)
					: commented
						? await gh.reviewThreads(owner, repo, number).catch(() => [])
						: [];
			const threadByComment = new Map(threads.map((t) => [t.firstCommentId, t]));

			// ledger update (findings this run + fixes)
			const nextLedger: Record<string, LedgerEntry> = { ...ledger };
			for (const pl of agg.all) {
				const f = pl.finding;
				const prev = nextLedger[pl.fp];
				const shownInSummary = agg.summaryOnly.some((x) => x.fp === pl.fp) || rejectedFps.has(pl.fp);
				// a finding that comes back (was fixed) and is now summary-only has no live comment: its old thread is
				// resolved, so it must be listed in the summary again rather than counted as "already commented"
				const reopened = prev?.status === "fixed";
				const commentId = posted.get(pl.fp) ?? (reopened && shownInSummary ? null : (prev?.commentId ?? null));
				nextLedger[pl.fp] = {
					fp: pl.fp,
					origin: originKey(f.origin),
					rule: f.rule,
					path: f.path,
					startLine: f.startLine,
					endLine: f.endLine,
					side: f.side ?? "RIGHT",
					severity: f.severity,
					title: f.title,
					deterministic: isDeterministic(f),
					blocking: !!f.blocking,
					status: prev?.status === "waived" || prev?.status === "suppressed" ? prev.status : "open",
					firstSeenSha: prev?.firstSeenSha ?? input.headSha,
					lastSeenSha: input.headSha,
					commentId,
					threadId: commentId
						? (threadByComment.get(commentId)?.id ?? prev?.threadId ?? null)
						: reopened
							? null
							: (prev?.threadId ?? null),
					inSummary: reopened ? shownInSummary : prev?.inSummary || shownInSummary,
					waiver: prev?.waiver ?? null,
					suppressedBy: prev?.suppressedBy ?? null,
				};
			}
			const fixedNow: LedgerEntry[] = [];
			for (const fp of agg.fixed) {
				const e = nextLedger[fp];
				if (!e) continue;
				// never auto-resolve a thread with a human reply unless it agrees (plan §4)
				const t = e.commentId ? threadByComment.get(e.commentId) : undefined;
				const humanReplied = (t?.replies ?? []).some((r) => r.author !== s.botLogin);
				const threadStillOpen = Object.values(nextLedger).some(
					(o) => o.fp !== fp && o.threadId === e.threadId && o.status === "open" && !agg.fixed.includes(o.fp),
				);
				if (e.commentId && e.threadId && !humanReplied && !t?.isResolved && !threadStillOpen)
					await pub.resolveFixed(fp, e.commentId, e.threadId, input.headSha);
				nextLedger[fp] = { ...e, status: "fixed", lastSeenSha: input.headSha };
				fixedNow.push(nextLedger[fp]!);
			}
			const possiblyFixed = agg.possiblyFixed.map((fp) => nextLedger[fp]).filter((e): e is LedgerEntry => !!e);
			for (const e of possiblyFixed) nextLedger[e.fp] = { ...e, status: "unknown" };

			const st = await runtime.snapshot(PrStateDoc, input.pr, context);
			const reviewedShas = [...(st?.lastReviewedSha ? [st.lastReviewedSha] : []), input.headSha];
			const tokens = (w.ai?.tokens ?? 0) + (w.checks?.tokens ?? 0);
			const usd = (w.ai?.usd ?? 0) + (w.checks?.usd ?? 0);
			const shownInLists = allFindings.filter((f) => {
				const st = ledger[fingerprint(f)]?.status;
				return st !== "suppressed" && st !== "waived";
			});
			// a finding with an inline comment (or a would-be-inline one) is in "Fix before merge" already, even when this
			// run placed it in the summary: never list it twice
			const fixListed = new Set(
				Object.values(nextLedger)
					.filter((e) => e.status === "open" && (e.commentId !== null || e.inSummary))
					.map((e) => e.fp),
			);
			const fsum = w.funnel ? funnelSummary(shownInLists, w.funnel, p.base.config.minSeverity, fixListed) : null;
			const { summary, checkText } = renderSummary({
				runId,
				headSha: input.headSha,
				pr: { owner, repo, number },
				resolvedComments: new Set(threads.filter((t) => t.isResolved).map((t) => t.firstCommentId)),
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
				...(fsum ? { funnel: fsum } : {}),
				...(p.areas?.stackNudge ? { stackNudge: p.areas.stackNudge } : {}),
				...(p.areas && p.areas.areas.length > 1
					? { areas: p.areas.areas.map((a) => ({ name: a.name, files: a.paths.length, lines: a.lines })) }
					: {}),
				...(p.areas?.skipped.length ? { skippedFiles: p.areas.skipped } : {}),
				...(tokens > 0
					? { cost: { tokens, usd, models: w.ai?.models ?? [], fallbackUsed: !!w.ai?.fallbackUsed } }
					: {}),
				configErrors: p.base.configErrors,
				reviewedShas,
			});
			if (await superseded(runtime, input, context)) return finishSuperseded(runtime, input, context);
			await pub.upsertSummary(summary, `final.${input.generation}`);
			const check = renderCheck(gate, scans, checkText);
			if (w.checkRunId) await pub.completeCheck(w.checkRunId, gate.conclusion, check.title, check.summary, check.text);

			await runtime.commit(async (tx: Tx) => {
				// merge into the CURRENT ledger: a waiver/suppression recorded by a reply while we were publishing
				// wins over our snapshot (the waiver's own gate re-run then reflects it)
				const ledgerDraft = await tx.doc(LedgerDoc, input.pr, null);
				const current = ledgerDraft.entries;
				const merged: Record<string, LedgerEntry> = { ...current };
				for (const [fp, e] of Object.entries(nextLedger)) {
					const cur = current[fp];
					// a status change, or a new waiver/suppression record on an already waived/suppressed entry (a repeated
					// waiver with a new reason), made while we were publishing
					const was = ledger[fp];
					const changedMeanwhile =
						cur &&
						(cur.status !== was?.status ||
							cur.waiver?.at !== was?.waiver?.at ||
							cur.suppressedBy !== was?.suppressedBy);
					merged[fp] =
						cur && changedMeanwhile && (cur.status === "waived" || cur.status === "suppressed")
							? { ...e, status: cur.status, waiver: cur.waiver, suppressedBy: cur.suppressedBy }
							: e;
				}
				ledgerDraft.entries = merged;
				const wd = await tx.doc(WorkDoc, runtime.taskId, "w", null);
				const ww = JSON.parse(wd.json) as Work;
				ww.conclusion = gate.conclusion;
				ww.posted = posted.size;
				// the AI review covered this head only if it ran: a failed review (or a failed Opus hunter in the funnel) must
				// not advance lastReviewedSha, or the next push would review only its own delta and the missed files never
				// get a look. A partial one does advance (most files were reviewed).
				ww.aiCovered = w.ai?.status !== "failed" && w.funnel?.hunt?.status !== "failed";
				wd.json = JSON.stringify(ww);
				return { status: "running", checkpoint: { phase: "finish" } };
			}, context);
		}),

		finish: guarded("finish", async (task, runtime, context) => {
			const input = task.input;
			const w = await work(runtime, context);
			const s = services();
			if (w?.prepared && !s.dryRun)
				await s.workspace.remove({ mirror: w.prepared.mirror, worktree: w.prepared.worktree }).catch(() => undefined);
			await runtime.commit(async (tx: Tx) => {
				const st = await tx.doc(PrStateDoc, input.pr, { installationId: input.installationId });
				// compare-and-set: only the current generation advances lastReviewedSha
				if (
					st.generation === input.generation &&
					st.epoch === input.epoch &&
					w?.conclusion &&
					w.conclusion !== "disabled" &&
					w.aiCovered !== false
				)
					st.lastReviewedSha = input.headSha;
				await releaseSlot(tx, input.pr, runtime.taskId as number, s.settings);
				return {
					status: "terminal",
					outcome: { status: "completed", result: { conclusion: w?.conclusion ?? "unknown", posted: w?.posted ?? 0 } },
				};
			}, context);
		}),
	},

	abort: async (task, runtime, context) => {
		await cancelCheckBestEffort(runtime, task.input, context);
		await runtime.commit(async (tx: Tx) => {
			await releaseSlot(tx, task.input.pr, runtime.taskId as number, services().settings);
			return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
		}, context);
	},
});

/**
 * Best-effort cleanup for a superseded/aborted review: complete its Check Run as `cancelled` and drop its worktree.
 * Never throws: slot release must not depend on GitHub or the filesystem (a failure here would fault the task and
 * leak the slot; found by spikes/m1/webhooks.ts).
 */
async function cancelCheckBestEffort(runtime: RT, input: ReviewInput, context: Context): Promise<void> {
	try {
		const s = services();
		const w = await work(runtime, context).catch(() => undefined);
		const checkRunId = await checkRunIdFor(runtime, input, w, context);
		if (checkRunId && !s.dryRun) {
			const { owner, repo } = parsePrKey(input.pr);
			await s.github(input.installationId).updateCheckRun(owner, repo, checkRunId, {
				status: "completed",
				conclusion: "cancelled",
				title: "Superseded",
				summary: "A newer commit or event replaced this review.",
			});
		}
		if (w?.prepared && !s.dryRun)
			await s.workspace.remove({ mirror: w.prepared.mirror, worktree: w.prepared.worktree });
	} catch (e) {
		try {
			services().log.warn({ pr: input.pr, err: (e as Error).message }, "cleanup after supersede failed");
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
	runtime: RT,
	input: ReviewInput,
	w: Work | undefined,
	context: Context,
): Promise<number | null> {
	if (w?.checkRunId) return w.checkRunId;
	const s = services();
	if (s.dryRun) return null;
	// the same keys the Publisher writes (outbox doc per run, run-unique external_id)
	const runKey = runKeyFor(runtime, input);
	const runId = runIdFor(runtime, input);
	const intent = (await runtime.snapshot(OutboxDoc, outboxKey(runKey, runId), context))?.intents["check.create"];
	if (!intent) return null;
	if (intent.state === "done") return ((intent.result as { id?: number } | null)?.id as number | undefined) ?? null;
	const { owner, repo } = parsePrKey(input.pr);
	const found = await s
		.github(input.installationId)
		.findCheckRun(owner, repo, input.headSha, checkExternalId(runKey, runId), "Bumblebee");
	return found?.id ?? null;
}

async function finishSuperseded(runtime: RT, input: ReviewInput, context: Context): Promise<void> {
	await cancelCheckBestEffort(runtime, input, context);
	await runtime.commit(async (tx: Tx) => {
		await releaseSlot(tx, input.pr, runtime.taskId as number, services().settings);
		return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
	}, context);
}

/** Lead pass (opt-in per repo): cross-file findings appended to the AI outcome; failures are notes, not errors. */
async function runLead(
	runtime: RT,
	p: Prepared,
	input: ReviewInput,
	ai: AiOutcome,
	ledger: Readonly<Record<string, LedgerEntry>>,
	title: string,
	body: string,
	context: Context,
): Promise<void> {
	const { leadTurn } = await import("../../agents/lead.ts");
	const { isAncestor } = await import("../../git/workspace.ts");
	const s = services();
	const pick = await s.admission.pick("lead");
	if ("unavailable" in pick) {
		if (pick.retryAt !== undefined) throw new RetryLater(pick.retryAt, pick.unavailable);
		return;
	}
	const metaDoc = await runtime.snapshot(LeadDoc, input.pr, context);
	const meta = metaDoc?.json ? JSON.parse(metaDoc.json) : undefined;
	const headAncestor = meta ? await isAncestor(p.mirror, meta.headSha, p.headSha) : true;
	const { fitDiff } = await import("../../review/diff-budget.ts");
	const { prDiff } = await import("../../git/workspace.ts");
	const stat = fitDiff(await prDiff(p.mirror, p.deltaFrom, p.headSha), 120_000).text;
	const r = await leadTurn(
		runtime,
		{
			meta,
			model: pick.model,
			worktree: p.worktree,
			allowedPaths: new Set(p.changedPaths),
			headAncestor,
			headSha: p.headSha,
			baseSha: p.baseSha,
			epoch: input.epoch,
			ledger,
			batchFindings: ai.findings.map((f) => ({
				path: f.path,
				startLine: f.startLine,
				endLine: f.endLine,
				severity: f.severity as "medium",
				category: f.category ?? "",
				title: f.title,
				body: f.body,
			})),
			diffSummary: stat,
			title,
			body,
		},
		context,
	).catch((e: Error) => ({ error: e.message }));
	if ("error" in r) {
		ai.detail = `${ai.detail ? `${ai.detail}; ` : ""}lead pass failed: ${r.error.slice(0, 160)}`;
		return;
	}
	for (const f of r.findings)
		ai.findings.push({
			origin: { kind: "ai", reviewer: "lead" },
			rule: f.category || "cross-file",
			path: f.path,
			startLine: f.startLine,
			endLine: f.endLine,
			severity: f.severity as never,
			category: f.category,
			title: f.title,
			body: f.body,
			blocking: false,
		});
	ai.tokens += r.tokens;
	ai.usd += r.usd;
	await runtime.commit(async (tx: Tx) => {
		(await tx.doc(LeadDoc, input.pr, null)).json = JSON.stringify(r.meta);
	}, context);
}

/** Design check hook (M7). Returns `disabled` until the design module is wired. */
async function runDesign(runtime: RT, p: Prepared, input: ReviewInput, context: Context): Promise<Work["design"]> {
	if (p.base.config.checks.design === false || !input.aiEnabled || !p.base.config.ai)
		return { status: "disabled", findings: [] };
	const mod = await import("../../checks/design/task.ts").catch(() => undefined);
	if (!mod) return { status: "disabled", detail: "design check not installed", findings: [] };
	return mod.runDesignCheck(runtime, p, context);
}

export { fingerprint };

/** ast-grep: tools dir → bundled node_modules binary → PATH. */
function astGrepBin(): string {
	const tools = services().scanners.toolsDir;
	const candidates = [tools ? join(tools, "ast-grep") : "", join(ROOT, "node_modules/.bin/ast-grep")].filter(Boolean);
	return candidates.find((c) => existsSync(c)) ?? "ast-grep";
}
