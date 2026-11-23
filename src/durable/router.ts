/**
 * Webhook routing: ONE Harness commit per delivery that
 *   1. de-duplicates the delivery id (bb.inbox),
 *   2. reduces the event into bb.prState (pure `reduce`),
 *   3. enqueues/coalesces a pending review and asks,
 *   4. starts work for free slots (`kick`) and replies,
 * and returns the task ids to abort *after* the commit (abort is not transactional; recoverOnBoot + reconciler
 * re-issue lost aborts).
 */
import type { Context } from "@earendil-works/chord/context";
import type { Harness, TaskId, Tx } from "@earendil-works/pi-durable";
import { ATLAS_DEFAULTS } from "../config/constants.ts";
import { serializeError } from "../core/errors.ts";
import { isPrKey, type PrKey } from "../core/pr-key.ts";
import type { BbEvent, PrSnapshot } from "../github/events.ts";
import { log } from "../log.ts";
import {
	AtlasRegistryDoc,
	AtlasRepoDoc,
	CatalogDoc,
	InboxDoc,
	type PendingReview,
	type PrState,
	PrStateDoc,
	type ReviewReason,
	SlotsDoc,
} from "./docs.ts";
import { enqueueWaiting, ensureConversation, kick, kickAtlas, type RouteSettings } from "./slots.ts";
import { AtlasMergeTask } from "./tasks/atlas-merge.ts";
import { ReplyTask } from "./tasks/reply.ts";
import { ReviewTask } from "./tasks/review.ts";

export type { RouteSettings };

export type RouteOutcome = {
	duplicate: boolean;
	abort: TaskId[];
	/** Side effects the caller performs after commit (they need the GitHub API, not durable state). */
	effects: Effect[];
};
export type Effect =
	| { kind: "neutral_check"; pr: PrKey; installationId: number; headSha: string; title: string; summary: string }
	| {
			kind: "react";
			installationId: number;
			pr: PrKey;
			commentId: number;
			reaction: "-1" | "eyes";
			on: "issue" | "review";
	  };

/** Subset of `BbEvent` reduced directly into `PrState` (ignore, thread_reply, and push_default are handled before `reduce`). */
export type ReducibleEvent = Exclude<BbEvent, { type: "ignore" } | { type: "thread_reply" } | { type: "push_default" }>;

// ─── pure reducer ────────────────────────────────────────────────────────

/** Event + current state → next state mutations (applied to the draft) + effects. No I/O. */
export function reduce(
	state: PrState,
	event: ReducibleEvent,
	now: number,
): {
	enqueue: PendingReview | null;
	abortActive: boolean;
	effects: Effect[];
	/** The pending review was promoted to priority: move its waiting-queue entry up too. */
	promote?: boolean;
} {
	const effects: Effect[] = [];
	let enqueue: PendingReview | null = null;
	let abortActive = false;
	let promote = false;
	const applySnap = (s: PrSnapshot) => {
		state.headSha = s.headSha;
		state.baseSha = s.baseSha;
		state.baseRef = s.baseRef;
		state.author = s.author;
		state.authorIsBot = s.authorIsBot;
		state.draft = s.draft;
		state.title = s.title;
		state.body = s.body;
		state.updatedAt = now;
	};
	const newGeneration = (reason: ReviewReason, priority: boolean) => {
		state.generation++;
		abortActive = state.active !== null && state.active.generation < state.generation;
		enqueue = {
			generation: state.generation,
			reason,
			priority,
			full: reason !== "push",
			aiEnabled: !state.authorIsBot,
		};
	};

	/** A writer asked for a review (command or force label): queue a full one, or promote the queued one. */
	const commandReview = (force?: string): { enqueue: PendingReview | null; promote: boolean } => {
		if (state.active && !state.pending)
			// a review is running for the current head: re-run after it, full scope
			return {
				enqueue: {
					generation: state.generation,
					reason: "command",
					priority: true,
					full: true,
					aiEnabled: true,
					...(force ? { force } : {}),
				},
				promote: false,
			};
		if (state.pending) {
			// promote the queued review (and its place in the waiting queue) instead of adding another; an explicit
			// command from a writer runs AI even on a bot's PR, like a fresh command review
			state.pending.priority = true;
			state.pending.full = true;
			state.pending.aiEnabled = true;
			if (force) state.pending.force = force;
			return { enqueue: null, promote: true };
		}
		return {
			enqueue: {
				generation: state.generation,
				reason: "command",
				priority: true,
				full: true,
				aiEnabled: true,
				...(force ? { force } : {}),
			},
			promote: false,
		};
	};

	switch (event.type) {
		case "pr": {
			const { snap } = event;
			// Metadata edits (including Bumblebee's own description PATCH) must not overwrite headSha/baseSha if delivered out of order.
			if (event.action === "edited_meta") {
				state.title = snap.title;
				state.body = snap.body;
				state.updatedAt = now;
				break;
			}
			const headChanged = state.headSha !== "" && state.headSha !== snap.headSha;
			applySnap(snap);
			// the webhook maps a reopen into draft to `draft`, and a closed PR can't otherwise be converted to draft:
			// on a closed PR that is a reopen (reset closed/epoch), held as a draft until `ready`
			const reopen = event.action === "reopened" || (state.closed && event.action === "draft");
			if (reopen) {
				state.epoch++;
				state.closed = false;
				state.merged = false;
			}
			// a PR reopened as a draft (or converted) waits for `ready`
			if (event.action === "draft" || (reopen && snap.draft)) {
				state.pending = null;
				if (state.active) abortActive = true;
				effects.push({
					kind: "neutral_check",
					pr: snap.pr,
					installationId: snap.installationId,
					headSha: snap.headSha,
					title: "Draft: review on ready",
					summary: "Bumblebee reviews this PR when it is marked ready for review.",
				});
				break;
			}
			const reason: ReviewReason = event.action;
			if (event.action === "push" && !headChanged && state.lastReviewedSha === snap.headSha) break; // replayed push
			newGeneration(reason, false);
			break;
		}
		case "closed": {
			applySnap(event.snap);
			state.closed = true;
			state.merged = event.merged;
			state.pending = null;
			state.asks = [];
			if (state.active) abortActive = true;
			break;
		}
		case "comment": {
			if (state.closed || event.authorIsBot) break;
			if (event.command.kind === "review") {
				// `--force` names the writer who forced it (shown with the forced review's cost)
				const r = commandReview(event.command.force ? event.author : undefined);
				enqueue = r.enqueue;
				promote = r.promote;
				effects.push({
					kind: "react",
					installationId: event.installationId,
					pr: event.pr,
					commentId: event.commentId,
					reaction: "eyes",
					on: event.source ?? "issue",
				});
			}
			break;
		}
		case "force_label": {
			if (!event.on) {
				state.forceLabel = null;
				break;
			}
			// the webhook let only a writer's label through; it lasts until the label is removed
			state.forceLabel = { by: event.by, at: now };
			if (state.closed || state.draft) break;
			const r = commandReview();
			enqueue = r.enqueue;
			promote = r.promote;
			break;
		}
		case "rerequested": {
			if (state.closed || event.headSha !== state.headSha) break;
			enqueue = state.pending ?? {
				generation: state.generation,
				reason: "rerequested",
				priority: true,
				full: true,
				aiEnabled: !state.authorIsBot,
			};
			break;
		}
	}
	return { enqueue, abortActive, effects, promote };
}

// ─── commit-side helpers ─────────────────────────────────────────────────

/** Start one reply task per queued ask (no review slot needed). Asks stay queued while paused. */
async function drainAsks(tx: Tx, state: PrState, pr: PrKey, settings: RouteSettings): Promise<void> {
	if (state.asks.length === 0 || settings.paused || state.closed) return;
	const conversationId = await ensureConversation(tx, state);
	for (const ask of state.asks.splice(0)) {
		const id = await tx.createTask(
			ReplyTask,
			{ pr, ask, installationId: state.installationId },
			{ ownership: { kind: "conversation" }, conversationId },
		);
		state.activeReplies.push(id);
	}
}

// ─── route ───────────────────────────────────────────────────────────────

export async function route(
	harness: Harness,
	delivery: string,
	event: BbEvent,
	settings: RouteSettings,
	context: Context,
	now = Date.now(),
	/** Reconcile: skip (without consuming the delivery id) if the PR's state was updated after this time. */
	opts: { ifNotUpdatedSince?: number } = {},
): Promise<RouteOutcome> {
	return harness.commit(async (tx) => {
		const inbox = await tx.doc(InboxDoc);
		if (inbox.seen[delivery] !== undefined) return { duplicate: true, abort: [], effects: [] };
		inbox.seen[delivery] = now;

		if (event.type === "ignore" || event.type === "push_default") return { duplicate: false, abort: [], effects: [] };

		const pr = event.type === "pr" || event.type === "closed" ? event.snap.pr : event.pr;
		const installationId =
			event.type === "pr" || event.type === "closed" ? event.snap.installationId : event.installationId;
		const state = await tx.doc(PrStateDoc, pr, { installationId });
		if (opts.ifNotUpdatedSince !== undefined && state.updatedAt > opts.ifNotUpdatedSince) {
			delete inbox.seen[delivery];
			return { duplicate: true, abort: [], effects: [] };
		}
		state.installationId = installationId;
		const catalog = await tx.doc(CatalogDoc);

		const effects: Effect[] = [];
		const abort: TaskId[] = [];

		if (event.type === "thread_reply") {
			// authorization and classification happen in bb.reply; here we only queue the ask
			if (event.authorIsBot || state.closed) return { duplicate: false, abort, effects };
			state.asks.push({
				kind: "thread_reply",
				id: delivery,
				commentId: event.commentId,
				threadCommentId: event.inReplyTo,
				author: event.author,
				body: event.body,
			});
		} else if (event.type === "comment" && event.command.kind !== "review") {
			if (event.authorIsBot || state.closed) return { duplicate: false, abort, effects };
			state.asks.push({
				kind: "command",
				id: delivery,
				commentId: event.commentId,
				source: event.source ?? "issue",
				author: event.author,
				command: event.command,
			});
		} else {
			const r = reduce(state, event, now);
			effects.push(...r.effects);
			if (r.abortActive && state.active) abort.push(state.active.taskId);
			if (r.enqueue) {
				state.pending = r.enqueue;
				enqueueWaiting(await tx.doc(SlotsDoc), pr, r.enqueue.priority, now);
			} else if (r.promote && state.pending) enqueueWaiting(await tx.doc(SlotsDoc), pr, true, now);
		}

		catalog.prs[pr] = { open: !state.closed, updatedAt: now };

		if (event.type === "closed" && event.merged && settings.atlasEnabled) {
			const repo = `${event.snap.owner}/${event.snap.repo}`;
			const reg = await tx.doc(AtlasRegistryDoc);
			const canTrack = Boolean(event.defaultBranch) || Object.hasOwn(reg.repos, repo);
			if (canTrack) {
				const atlasRepo = await tx.doc(AtlasRepoDoc, repo, { installationId });
				const expectedDefault = event.defaultBranch ?? atlasRepo.defaultBranch;
				if (expectedDefault && event.snap.baseRef === expectedDefault) {
					atlasRepo.installationId = installationId;
					if (event.cloneUrl) atlasRepo.cloneUrl = event.cloneUrl;
					if (event.defaultBranch) atlasRepo.defaultBranch = event.defaultBranch;
					if (!atlasRepo.pendingPrs.some((p) => p.pr === event.snap.number)) {
						atlasRepo.pendingPrs.push({
							pr: event.snap.number,
							title: event.snap.title,
							body: event.snap.body.slice(0, 6000),
							author: event.snap.author,
							authorIsBot: event.snap.authorIsBot,
							headSha: event.snap.headSha,
							baseSha: event.snap.baseSha,
							...(event.mergeSha ? { mergeSha: event.mergeSha } : {}),
							mergedAt: new Date(now).toISOString(),
						});
						if (atlasRepo.pendingPrs.length > ATLAS_DEFAULTS.maxPendingPrs) {
							atlasRepo.pendingPrs = atlasRepo.pendingPrs.slice(-ATLAS_DEFAULTS.maxPendingPrs);
						}
					}
					atlasRepo.dirty = true;
					atlasRepo.updatedAt = now;
					reg.repos[repo] = { updatedAt: now };
					await kickAtlas(tx, repo, atlasRepo, settings, AtlasMergeTask);
				}
			}
		}

		await drainAsks(tx, state, pr, settings);
		await kick(tx, settings, ReviewTask);
		return { duplicate: false, abort, effects };
	}, context);
}

export type AtlasTrigger =
	| {
			readonly kind: "push_default";
			readonly installationId: number;
			readonly repo: string;
			readonly defaultBranch: string;
			readonly cloneUrl: string;
	  }
	| {
			readonly kind: "refresh";
			readonly repo: string;
			readonly installationId?: number;
			readonly defaultBranch?: string;
			readonly cloneUrl?: string;
			readonly force?: boolean;
			readonly manual?: boolean;
	  };

export type AtlasRouteOutcome = {
	readonly duplicate: boolean;
	readonly queued: boolean;
	readonly cooldownUntil?: number;
};

/** Route default-branch pushes, reconcile catch-ups, or manual refreshes into `AtlasRepoDoc` + `bb.atlas.merge`. */
export async function routeAtlas(
	harness: Harness,
	delivery: string | undefined,
	trigger: AtlasTrigger,
	settings: RouteSettings,
	context: Context,
	now = Date.now(),
): Promise<AtlasRouteOutcome> {
	return harness.commit(async (tx) => {
		if (delivery) {
			const inbox = await tx.doc(InboxDoc);
			if (inbox.seen[delivery] !== undefined) return { duplicate: true, queued: false };
			inbox.seen[delivery] = now;
		}
		if (!settings.atlasEnabled) return { duplicate: false, queued: false };

		const atlasRepo = await tx.doc(
			AtlasRepoDoc,
			trigger.repo,
			trigger.installationId !== undefined ? { installationId: trigger.installationId } : {},
		);
		if (trigger.kind === "push_default") {
			atlasRepo.installationId = trigger.installationId;
			atlasRepo.defaultBranch = trigger.defaultBranch;
			atlasRepo.cloneUrl = trigger.cloneUrl;
		} else {
			if (trigger.installationId !== undefined) atlasRepo.installationId = trigger.installationId;
			if (trigger.defaultBranch) atlasRepo.defaultBranch = trigger.defaultBranch;
			if (trigger.cloneUrl) atlasRepo.cloneUrl = trigger.cloneUrl;
			if (trigger.manual) {
				const until = atlasRepo.lastManualRefreshAt + ATLAS_DEFAULTS.refreshCooldownMs;
				if (atlasRepo.lastManualRefreshAt > 0 && now < until) {
					return { duplicate: false, queued: false, cooldownUntil: until };
				}
				atlasRepo.lastManualRefreshAt = now;
			}
			if (trigger.force !== false) atlasRepo.forceRefresh = true;
		}

		atlasRepo.dirty = true;
		atlasRepo.updatedAt = now;
		const reg = await tx.doc(AtlasRegistryDoc);
		reg.repos[trigger.repo] = { updatedAt: now };
		await kickAtlas(tx, trigger.repo, atlasRepo, settings, AtlasMergeTask);
		return { duplicate: false, queued: true };
	}, context);
}

export async function applyAborts(harness: Harness, ids: readonly TaskId[], context: Context): Promise<void> {
	for (const id of ids)
		await harness.abortTask(id, context).catch((e: unknown) => {
			log.warn({ taskId: id, err: serializeError(e) }, "abortTask failed");
		});
}

/**
 * Boot / periodic repair: free slots held by dead tasks, re-abort superseded actives whose abort was lost,
 * drop inbox entries past TTL, then kick.
 */
export async function repair(
	harness: Harness,
	settings: RouteSettings,
	context: Context,
	inboxTtlMs: number,
	now = Date.now(),
): Promise<{ freed: string[]; reAborted: TaskId[] }> {
	// slots BEFORE liveness: a review created after this snapshot is not a candidate, and one in it that inspect()
	// doesn't list really ended (task ids are never reused); the commit re-checks the entry is unchanged.
	const slots = await harness.snapshot(SlotsDoc, context);
	const atlasActiveBefore = new Map<string, string>();
	if (settings.atlasEnabled) {
		const regSnap = await harness.snapshot(AtlasRegistryDoc, context);
		for (const repo of Object.keys(regSnap?.repos ?? {})) {
			const st = await harness.snapshot(AtlasRepoDoc, repo, context);
			if (st?.activeTaskId !== null && st?.activeTaskId !== undefined) {
				atlasActiveBefore.set(repo, String(st.activeTaskId));
			}
		}
	}
	const liveByKey = new Map<string, TaskId>(
		(await harness.inspect(context)).tasks.map((t) => [String(t.record.id), t.record.id]),
	);
	const freed: { taskId: string; pr: PrKey }[] = [];
	const reAborted: TaskId[] = [];
	for (const [taskId, pr] of Object.entries(slots?.held ?? {})) {
		const liveId = liveByKey.get(taskId);
		if (liveId === undefined) {
			freed.push({ taskId, pr });
			continue;
		}
		const st = await harness.snapshot(PrStateDoc, pr, context);
		if (st && (st.closed || st.draft || (st.active && st.active.generation < st.generation))) reAborted.push(liveId);
	}
	await harness.commit(async (tx) => {
		const s = await tx.doc(SlotsDoc);
		for (const { taskId, pr } of freed) {
			if (s.held[taskId] !== pr) continue;
			delete s.held[taskId];
			const st = await tx.doc(PrStateDoc, pr, { installationId: 0 });
			if (st.active && String(st.active.taskId) === taskId) st.active = null;
			if (st.pending && !st.closed) enqueueWaiting(s, pr, st.pending.priority, now);
		}
		const inbox = await tx.doc(InboxDoc);
		for (const [id, at] of Object.entries(inbox.seen)) if (now - at > inboxTtlMs) delete inbox.seen[id];
		// asks queued while paused: only another event for the same PR would drain them otherwise
		if (!settings.paused) {
			const catalog = await tx.doc(CatalogDoc);
			for (const [pr, c] of Object.entries(catalog.prs)) {
				if (!c.open || !isPrKey(pr)) continue;
				const st = await tx.doc(PrStateDoc, pr, { installationId: 0 });
				await drainAsks(tx, st, pr, settings);
			}
		}
		if (settings.atlasEnabled) {
			const reg = await tx.doc(AtlasRegistryDoc);
			for (const repo of Object.keys(reg.repos)) {
				const st = await tx.doc(AtlasRepoDoc, repo, {});
				const deadId = atlasActiveBefore.get(repo);
				if (
					deadId !== undefined &&
					st.activeTaskId !== null &&
					String(st.activeTaskId) === deadId &&
					!liveByKey.has(deadId)
				) {
					st.activeTaskId = null;
					freed.push({ taskId: deadId, pr: `${repo}#0` as PrKey });
				}
				await kickAtlas(tx, repo, st, settings, AtlasMergeTask);
			}
		}
		await kick(tx, settings, ReviewTask, s);
	}, context);
	await applyAborts(harness, reAborted, context);
	return { freed: freed.map((f) => `${f.taskId}:${f.pr}`), reAborted };
}
