/**
 * Durable review-slot table and waiting queue. Kept as a leaf module (depends only on `docs.ts`) with the review
 * task definition passed in, so `router.ts`, `review.ts` and `reply.ts` share slot management with zero import cycles.
 */
import type { ConversationId, Task, Tx } from "@earendil-works/pi-durable";
import type { PrKey } from "../core/pr-key.ts";
import { type PrState, PrStateDoc, type ReviewReason, type Slots, SlotsDoc } from "./docs.ts";

export type RouteSettings = { maxReviews: number; paused: boolean };

/** Input shape `kick` constructs when starting a review task. */
export type ReviewStartInput = {
	pr: PrKey;
	generation: number;
	epoch: number;
	headSha: string;
	baseSha: string;
	baseRef: string;
	reason: ReviewReason;
	full: boolean;
	aiEnabled: boolean;
	force?: string;
	installationId: number;
};

// biome-ignore lint/suspicious/noExplicitAny: task checkpoint/result/hooks generics vary per caller
export type ReviewTaskRef = Task<ReviewStartInput, any, any, any>;

export async function ensureConversation(tx: Tx, state: PrState): Promise<ConversationId> {
	if (state.conversationId === null) {
		const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
		state.conversationId = conv.id as number;
	}
	return state.conversationId as ConversationId;
}

export function enqueueWaiting(slots: Slots, pr: PrKey, priority: boolean, now: number): void {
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
export async function kick(tx: Tx, settings: RouteSettings, reviewTask: ReviewTaskRef, slots?: Slots): Promise<void> {
	if (settings.paused) return;
	slots ??= await tx.doc(SlotsDoc);
	const keep: Slots["waiting"] = [];
	while (Object.keys(slots.held).length < settings.maxReviews && slots.waiting.length > 0) {
		// the burst count is persisted, so it survives slots freeing one at a time across kicks
		const pri = slots.waiting.find((w) => w.priority);
		const normal = slots.waiting.find((w) => !w.priority);
		const next = pri && (!normal || (slots.priorityBurst ?? 0) < PRIORITY_BURST) ? pri : normal!;
		slots.waiting.splice(slots.waiting.indexOf(next), 1);
		const state = await tx.doc(PrStateDoc, next.pr, { installationId: 0 });
		// a draft waits for `ready` (which queues it again): don't spend a slot on a review that would abort at once
		if (state.pending === null || state.closed || state.draft) continue;
		if (state.active !== null) {
			keep.push(next);
			continue;
		}
		const conversationId = await ensureConversation(tx, state);
		const p = state.pending;
		const taskId = await tx.createTask(
			reviewTask,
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
				...(p.force ? { force: p.force } : {}),
				installationId: state.installationId,
			},
			{ ownership: { kind: "conversation" }, conversationId },
		);
		state.pending = null;
		state.active = { taskId: taskId as number, generation: p.generation };
		slots.held[String(taskId)] = next.pr;
		slots.priorityBurst = next.priority ? (slots.priorityBurst ?? 0) + 1 : 0;
	}
	slots.waiting.unshift(...keep);
}

/** Release a review's slot and start the next waiting review, inside the caller's commit. */
export async function releaseSlot(
	tx: Tx,
	pr: PrKey,
	taskId: number,
	settings: RouteSettings,
	reviewTask: ReviewTaskRef,
): Promise<void> {
	const state = await tx.doc(PrStateDoc, pr, { installationId: 0 });
	if (state.active?.taskId === taskId) state.active = null;
	const slots = await tx.doc(SlotsDoc);
	delete slots.held[String(taskId)];
	// a pending review left behind by a supersede must be queued again
	if (state.pending && !state.closed) enqueueWaiting(slots, pr, state.pending.priority, Date.now());
	await kick(tx, settings, reviewTask, slots);
}
