/**
 * Webhook routing: ONE Harness commit per delivery that
 *   1. de-duplicates the delivery id (bb.inbox),
 *   2. reduces the event into bb.prState (pure `reduce`),
 *   3. enqueues/coalesces a pending review and asks,
 *   4. starts work for free slots (`kick`) and replies,
 * and returns the task ids to abort *after* the commit (abort is not transactional; recoverOnBoot + reconciler
 * re-issue lost aborts). Patterns validated in spikes/durable-toy.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, TaskId, Tx } from "@earendil-works/pi-durable";
import type { BbEvent, PrSnapshot } from "../github/events.ts";
import {
	CatalogDoc,
	InboxDoc,
	type PendingAsk,
	type PendingReview,
	type PrKey,
	type PrState,
	PrStateDoc,
	RepoStateDoc,
	type ReviewReason,
	type Slots,
	SlotsDoc,
} from "./docs.ts";
import { ReplyTask, ReviewTask } from "./tasks/registry.ts";

export type RouteSettings = { maxReviews: number; paused: boolean };

export type RouteOutcome = {
	duplicate: boolean;
	abort: number[];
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
	  }
	| { kind: "kick_index"; installationId: number; repo: string; sha: string }
	| { kind: "kick_atlas"; installationId: number; repo: string };

// ─── pure reducer ────────────────────────────────────────────────────────

/** Event + current state → next state mutations (applied to the draft) + effects. No I/O. */
export function reduce(
	state: PrState,
	event: BbEvent,
	now: number,
): { enqueue: PendingReview | null; abortActive: boolean; asks: PendingAsk[]; effects: Effect[] } {
	const effects: Effect[] = [];
	let enqueue: PendingReview | null = null;
	let abortActive = false;
	const asks: PendingAsk[] = [];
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

	switch (event.type) {
		case "pr": {
			const { snap } = event;
			const headChanged = state.headSha !== "" && state.headSha !== snap.headSha;
			applySnap(snap);
			if (event.action === "draft") {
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
			if (event.action === "edited_meta") break;
			if (event.action === "reopened") {
				state.epoch++;
				state.closed = false;
				state.merged = false;
				state.leadConversationId = null;
			}
			const reason: ReviewReason =
				event.action === "push"
					? "push"
					: event.action === "base_changed"
						? "base_changed"
						: event.action === "ready"
							? "ready"
							: event.action === "reopened"
								? "reopened"
								: "opened";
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
			if (state.closed) break;
			if (event.command.kind === "review") {
				if (state.active && !state.pending) {
					// a review is running for the current head: re-run after it, full scope
					enqueue = { generation: state.generation, reason: "command", priority: true, full: true, aiEnabled: true };
				} else if (state.pending) {
					state.pending.priority = true;
					state.pending.full = true;
				} else {
					enqueue = { generation: state.generation, reason: "command", priority: true, full: true, aiEnabled: true };
				}
				effects.push({
					kind: "react",
					installationId: event.installationId,
					pr: event.pr,
					commentId: event.commentId,
					reaction: "eyes",
					on: "issue",
				});
			}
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
		default:
			break;
	}
	return { enqueue, abortActive, asks, effects };
}

// ─── commit-side helpers ─────────────────────────────────────────────────

async function ensureConversation(tx: Tx, state: PrState): Promise<ConversationId> {
	if (state.conversationId === null) {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		state.conversationId = conv.id as number;
	}
	return state.conversationId as ConversationId;
}

function enqueueWaiting(slots: Slots, pr: PrKey, priority: boolean, now: number): void {
	const at = slots.waiting.findIndex((w) => w.pr === pr);
	if (at >= 0) slots.waiting[at]!.priority ||= priority;
	else slots.waiting.push({ pr, priority, since: now });
}

/**
 * Start waiting reviews while slots are free. Commands first, then FIFO; at most `PRIORITY_BURST` priority starts
 * in a row before the oldest normal one goes (fairness). A PR whose previous review is still being aborted stays
 * in the queue until its abort handler releases the slot (spike finding).
 */
const PRIORITY_BURST = 3;
export async function kick(tx: Tx, settings: RouteSettings, slots?: Slots): Promise<void> {
	if (settings.paused) return;
	slots ??= await tx.doc(SlotsDoc);
	const keep: Slots["waiting"] = [];
	let burst = 0;
	while (Object.keys(slots.held).length < settings.maxReviews && slots.waiting.length > 0) {
		const pri = slots.waiting.filter((w) => w.priority);
		const pickPriority = pri.length > 0 && burst < PRIORITY_BURST;
		const next = pickPriority ? pri[0]! : slots.waiting[0]!;
		slots.waiting.splice(slots.waiting.indexOf(next), 1);
		burst = pickPriority ? burst + 1 : 0;
		const state = await tx.doc(PrStateDoc, next.pr, { installationId: 0 });
		if (state.pending === null || state.closed) continue;
		if (state.active !== null) {
			keep.push(next);
			continue;
		}
		const conversationId = await ensureConversation(tx, state);
		const p = state.pending;
		const taskId = await tx.createTask(
			ReviewTask,
			{
				pr: next.pr,
				generation: p.generation,
				epoch: state.epoch,
				headSha: state.headSha,
				baseSha: state.baseSha,
				baseRef: state.baseRef,
				reason: p.reason,
				full: p.full,
				aiEnabled: p.aiEnabled,
				installationId: state.installationId,
			},
			{ ownership: { kind: "conversation" }, conversationId },
		);
		state.pending = null;
		state.active = { taskId: taskId as number, generation: p.generation };
		slots.held[String(taskId)] = next.pr;
	}
	slots.waiting.unshift(...keep);
}

/** Release a review's slot and start the next waiting review, inside the caller's commit. */
export async function releaseSlot(tx: Tx, pr: PrKey, taskId: number, settings: RouteSettings): Promise<void> {
	const state = await tx.doc(PrStateDoc, pr, { installationId: 0 });
	if (state.active?.taskId === taskId) state.active = null;
	const slots = await tx.doc(SlotsDoc);
	delete slots.held[String(taskId)];
	// a pending review left behind by a supersede must be queued again
	if (state.pending && !state.closed) enqueueWaiting(slots, pr, state.pending.priority, Date.now());
	await kick(tx, settings, slots);
}

// ─── route ───────────────────────────────────────────────────────────────

export async function route(
	harness: Harness,
	delivery: string,
	event: BbEvent,
	settings: RouteSettings,
	context: Context,
	now = Date.now(),
): Promise<RouteOutcome> {
	return harness.commit(async (tx) => {
		const inbox = await tx.doc(InboxDoc);
		if (inbox.seen[delivery] !== undefined) return { duplicate: true, abort: [], effects: [] };
		inbox.seen[delivery] = now;

		if (event.type === "ignore") return { duplicate: false, abort: [], effects: [] };

		if (event.type === "push_default") {
			const repo = await tx.doc(RepoStateDoc, event.repo, { installationId: event.installationId });
			repo.pendingIndexSha = event.sha;
			const catalog = await tx.doc(CatalogDoc);
			catalog.repos[event.repo] = event.installationId;
			return {
				duplicate: false,
				abort: [],
				effects: [{ kind: "kick_index", installationId: event.installationId, repo: event.repo, sha: event.sha }],
			};
		}

		const pr = event.type === "pr" || event.type === "closed" ? event.snap.pr : event.pr;
		const installationId =
			event.type === "pr" || event.type === "closed" ? event.snap.installationId : event.installationId;
		const state = await tx.doc(PrStateDoc, pr, { installationId });
		state.installationId = installationId;
		const catalog = await tx.doc(CatalogDoc);
		const repoName = pr.slice(0, pr.indexOf("#"));
		catalog.repos[repoName] = installationId;

		const effects: Effect[] = [];
		const abort: number[] = [];

		if (event.type === "thread_reply") {
			// authorization and classification happen in bb.reply; here we only queue the ask
			if (event.authorIsBot || state.closed) return { duplicate: false, abort, effects };
			state.asks.push({
				id: delivery,
				commentId: event.commentId,
				threadCommentId: event.inReplyTo,
				author: event.author,
				body: event.body,
				authorCanWrite: false,
				isPrAuthor: event.author === state.author,
			});
		} else if (event.type === "comment" && event.command.kind !== "review") {
			if (event.authorIsBot || state.closed) return { duplicate: false, abort, effects };
			state.asks.push({
				id: delivery,
				commentId: event.commentId,
				threadCommentId: null,
				author: event.author,
				body: JSON.stringify(event.command),
				authorCanWrite: false,
				isPrAuthor: event.author === state.author,
			});
		} else {
			const r = reduce(state, event, now);
			effects.push(...r.effects);
			if (r.abortActive && state.active) abort.push(state.active.taskId);
			if (r.enqueue) {
				state.pending = r.enqueue;
				enqueueWaiting(await tx.doc(SlotsDoc), pr, r.enqueue.priority, now);
			}
		}

		catalog.prs[pr] = { open: !state.closed, updatedAt: now };

		if (event.type === "closed" && event.merged) {
			const repo = await tx.doc(RepoStateDoc, repoName, { installationId });
			repo.pendingMerges.push({
				pr: Number(pr.slice(pr.indexOf("#") + 1)),
				mergeSha: event.mergeSha ?? event.snap.headSha,
				at: now,
			});
			effects.push({ kind: "kick_atlas", installationId, repo: repoName });
		}

		// replies: one task per ask, no review slot needed
		if (state.asks.length > 0 && !settings.paused) {
			const conversationId = await ensureConversation(tx, state);
			for (const ask of state.asks.splice(0)) {
				const id = await tx.createTask(
					ReplyTask,
					{ pr, ask, installationId },
					{ ownership: { kind: "conversation" }, conversationId },
				);
				state.activeReplies.push(id as number);
			}
		}

		await kick(tx, settings);
		return { duplicate: false, abort, effects };
	}, context);
}

export async function applyAborts(harness: Harness, ids: readonly number[], context: Context): Promise<void> {
	for (const id of ids) await harness.abortTask(id as TaskId, context).catch(() => undefined);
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
): Promise<{ freed: string[]; reAborted: number[] }> {
	const live = new Set((await harness.inspect(context)).tasks.map((t) => t.record.id as number));
	const slots = await harness.snapshot(SlotsDoc, context);
	const freed: string[] = [];
	const reAborted: number[] = [];
	for (const [taskId, pr] of Object.entries(slots?.held ?? {})) {
		if (!live.has(Number(taskId))) {
			freed.push(`${taskId}:${pr}`);
			continue;
		}
		const st = await harness.snapshot(PrStateDoc, pr, context);
		if (st && (st.closed || st.draft || (st.active && st.active.generation < st.generation)))
			reAborted.push(Number(taskId));
	}
	await harness.commit(async (tx) => {
		const s = await tx.doc(SlotsDoc);
		for (const f of freed) {
			const i = f.indexOf(":");
			const taskId = f.slice(0, i);
			const pr = f.slice(i + 1);
			delete s.held[taskId];
			const st = await tx.doc(PrStateDoc, pr, { installationId: 0 });
			if (st.active?.taskId === Number(taskId)) st.active = null;
			if (st.pending && !st.closed) enqueueWaiting(s, pr, st.pending.priority, now);
		}
		const inbox = await tx.doc(InboxDoc);
		for (const [id, at] of Object.entries(inbox.seen)) if (now - at > inboxTtlMs) delete inbox.seen[id];
		await kick(tx, settings, s);
	}, context);
	await applyAborts(harness, reAborted, context);
	return { freed, reAborted };
}
