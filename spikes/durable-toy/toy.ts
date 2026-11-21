/**
 * M0 spike: per-PR state doc + short tasks, abort-on-supersede, slot rebuild, outbox reconcile.
 * Not production code. Validates the pi-durable shapes the plan relies on.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	type ConversationId,
	createRegistry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTask,
	Harness,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// ─── Docs ────────────────────────────────────────────────────────────────

export type PrState = {
	conversationId: number | null;
	generation: number;
	headSha: string;
	pending: { generation: number; priority: boolean } | null;
	active: { taskId: number; generation: number } | null;
	lastReviewedSha: string | null;
	closed: boolean;
};

export const PrStateDoc = defineDocFamily<PrState, null>({
	kind: "bb.prState",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		conversationId: null,
		generation: 0,
		headSha: "",
		pending: null,
		active: null,
		lastReviewedSha: null,
		closed: false,
	}),
	checkpointWhen: () => true,
});

export type Slots = { max: number; held: Record<string, string>; waiting: { pr: string; priority: boolean }[] };
export const SlotsDoc = defineDoc<Slots>({
	kind: "bb.slots",
	version: 1,
	scope: "session",
	initial: () => ({ max: 2, held: {}, waiting: [] }),
	checkpointWhen: () => true,
});

export type Outbox = { intents: Record<string, { state: "pending" | "done"; ref?: string }> };
export const OutboxDoc = defineDocFamily<Outbox, null>({
	kind: "bb.outbox",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ intents: {} }),
	checkpointWhen: () => true,
});

export type Inbox = { seen: Record<string, number> };
export const InboxDoc = defineDoc<Inbox>({
	kind: "bb.inbox",
	version: 1,
	scope: "session",
	initial: () => ({ seen: {} }),
	checkpointWhen: () => true,
});

// ─── Fake GitHub (file-backed so it survives kill -9) ─────────────────────

export const GH_FILE = process.env.BB_FAKE_GH ?? "/tmp/bb-fake-gh.jsonl";
export function ghList(): { marker: string; pr: string; sha: string }[] {
	if (!existsSync(GH_FILE)) return [];
	return readFileSync(GH_FILE, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}
function ghPost(item: { marker: string; pr: string; sha: string }): string {
	appendFileSync(GH_FILE, `${JSON.stringify(item)}\n`);
	return `review-${ghList().length}`;
}

function crashAt(point: string): void {
	if (process.env.CRASH_AT === point) {
		console.log(`[crash] ${point}`);
		process.kill(process.pid, "SIGKILL");
	}
}

// ─── Review task ─────────────────────────────────────────────────────────

type ReviewInput = { pr: string; generation: number; headSha: string };
type ReviewCheckpoint =
	| { phase: "debounce" }
	| { phase: "work" }
	| { phase: "publish" }
	| { phase: "finish"; ref: string };

const DEBOUNCE_MS = Number(process.env.BB_DEBOUNCE_MS ?? 300);
const WORK_MS = Number(process.env.BB_WORK_MS ?? 300);

/** Release this PR's slot and start the next waiting review, inside the caller's commit. */
async function releaseAndKick(tx: Tx, pr: string, taskId: number): Promise<void> {
	const state = await tx.doc(PrStateDoc, pr, null);
	if (state.active?.taskId === taskId) state.active = null;
	const slots = await tx.doc(SlotsDoc);
	delete slots.held[String(taskId)];
	await kick(tx, slots);
}

/** Start as many waiting reviews as free slots allow. Mutates docs and creates tasks in `tx`. */
export async function kick(tx: Tx, slots?: Slots): Promise<void> {
	slots ??= await tx.doc(SlotsDoc);
	// commands first, then FIFO
	slots.waiting.sort((a, b) => Number(b.priority) - Number(a.priority));
	const keep: Slots["waiting"] = [];
	while (Object.keys(slots.held).length < slots.max && slots.waiting.length > 0) {
		const next = slots.waiting.shift()!;
		const state = await tx.doc(PrStateDoc, next.pr, null);
		if (state.pending === null || state.closed || state.conversationId === null) continue; // nothing to run: drop
		if (state.active !== null) {
			keep.push(next); // an older review still holds this PR (being aborted): retry on its release
			continue;
		}
		const generation = state.pending.generation;
		const taskId = await tx.createTask(
			ReviewTask,
			{ pr: next.pr, generation, headSha: state.headSha },
			{ ownership: { kind: "conversation" }, conversationId: state.conversationId as ConversationId },
		);
		state.pending = null;
		state.active = { taskId: taskId as number, generation };
		slots.held[String(taskId)] = next.pr;
	}
	slots.waiting.unshift(...keep);
}

async function superseded(
	runtime: Pick<import("../../src/durable/util.ts").AnyRuntime, "snapshot">,
	input: ReviewInput,
	context: Context,
): Promise<boolean> {
	const state = (await runtime.snapshot(PrStateDoc, input.pr, context)) as PrState | undefined;
	return state === undefined || state.generation !== input.generation || state.closed;
}

export const ReviewTask = defineTask<ReviewInput, ReviewCheckpoint, { ref: string } | null>({
	name: "bb.review",
	version: 1,
	initial: () => ({ phase: "debounce" }),
	phases: {
		debounce: (_task, runtime, context) => runtime.sleepUntil(Date.now() + DEBOUNCE_MS, { phase: "work" }, context),
		work: async (task, runtime, context) => {
			if (await superseded(runtime, task.input, context)) {
				return runtime.commit(async (tx) => {
					await releaseAndKick(tx, task.input.pr, runtime.taskId as number);
					return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
				}, context);
			}
			// pretend to scan + review; respects abort via runtime.signal
			await new Promise<void>((resolve, reject) => {
				const t = setTimeout(resolve, WORK_MS);
				runtime.signal.addEventListener("abort", () => {
					clearTimeout(t);
					reject(runtime.signal.reason);
				});
			});
			crashAt("mid_work");
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "publish" } }), context);
		},
		publish: async (task, runtime, context) => {
			const key = `${task.input.pr}:${task.input.generation}`;
			const marker = `bb:run=${runtime.taskId}`;
			// 1. record intent (idempotent: re-running this phase finds it)
			const intent = await runtime.commit(async (tx) => {
				const outbox = await tx.doc(OutboxDoc, key, null);
				outbox.intents.review ??= { state: "pending" };
				return undefined;
			}, context);
			void intent;
			const outbox = (await runtime.snapshot(OutboxDoc, key, context)) as Outbox;
			let ref = outbox.intents.review?.ref;
			if (outbox.intents.review?.state !== "done") {
				// 2. reconcile before posting: did a previous invocation already post it?
				const existing = ghList().findIndex((r) => r.marker === marker);
				if (existing >= 0) {
					ref = `review-${existing + 1}`;
					console.log(`[outbox] reconciled existing ${ref} for ${marker}`);
				} else {
					ref = ghPost({ marker, pr: task.input.pr, sha: task.input.headSha });
					console.log(`[outbox] posted ${ref} for ${marker}`);
				}
				crashAt("after_post");
				// 3. mark done
				await runtime.commit(async (tx) => {
					const o = await tx.doc(OutboxDoc, key, null);
					o.intents.review = { state: "done", ref };
					return { status: "running", checkpoint: { phase: "finish", ref: ref! } };
				}, context);
				return;
			}
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "finish", ref: ref! } }), context);
		},
		finish: (task, runtime, context) =>
			runtime.commit(async (tx) => {
				const state = await tx.doc(PrStateDoc, task.input.pr, null);
				// compare-and-set: only advance if our generation is still current
				if (state.generation === task.input.generation) state.lastReviewedSha = task.input.headSha;
				await releaseAndKick(tx, task.input.pr, runtime.taskId as number);
				return { status: "terminal", outcome: { status: "completed", result: { ref: task.state.checkpoint.ref } } };
			}, context),
	},
	abort: (task, runtime, context) =>
		runtime.commit(async (tx) => {
			// a real impl would also complete the Check Run as `cancelled` via the outbox
			await releaseAndKick(tx, task.input.pr, runtime.taskId as number);
			return { status: "terminal", outcome: { status: "aborted", reason: "superseded" } };
		}, context),
});

// ─── Harness + router ────────────────────────────────────────────────────

export async function openHarness(path: string, context: Context): Promise<Harness> {
	const registry = createRegistry();
	registry.install(defineExtension({ name: "bb", tasks: [ReviewTask] }));
	const harness = await Harness.open(
		await openNodeSqliteStorage(path),
		{
			models: createModels(),
			registry,
			onReport: (r) => console.log(`[report] ${r.kind}`, (r as { error?: unknown }).error ?? ""),
		},
		context,
	);
	return harness;
}

export type PrEvent =
	| { delivery: string; pr: string; kind: "push"; headSha: string }
	| { delivery: string; pr: string; kind: "command" }
	| { delivery: string; pr: string; kind: "close" };

/**
 * One commit: dedupe delivery, reduce event into prState, enqueue, kick. Returns task ids to abort (after commit).
 */
export async function route(
	harness: Harness,
	event: PrEvent,
	context: Context,
): Promise<{ abort: number[]; duplicate: boolean }> {
	return harness.commit(async (tx) => {
		const inbox = await tx.doc(InboxDoc);
		if (inbox.seen[event.delivery] !== undefined) return { abort: [], duplicate: true };
		inbox.seen[event.delivery] = Date.now();

		const state = await tx.doc(PrStateDoc, event.pr, null);
		if (state.conversationId === null) {
			const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
			state.conversationId = conv.id as number;
		}
		const abort: number[] = [];
		const slots = await tx.doc(SlotsDoc);
		const enqueue = (priority: boolean) => {
			state.pending = { generation: state.generation, priority };
			const at = slots.waiting.findIndex((w) => w.pr === event.pr);
			if (at >= 0) slots.waiting[at]!.priority ||= priority;
			else slots.waiting.push({ pr: event.pr, priority });
		};
		if (event.kind === "push") {
			state.generation++;
			state.headSha = event.headSha;
			if (state.active !== null && state.active.generation < state.generation) abort.push(state.active.taskId);
			enqueue(false);
		} else if (event.kind === "command") {
			if (state.active === null) enqueue(true);
		} else {
			state.closed = true;
			state.pending = null;
			if (state.active !== null) abort.push(state.active.taskId);
		}
		await kick(tx, slots);
		return { abort, duplicate: false };
	}, context);
}

/** Abort superseded tasks; safe to call repeatedly. */
export async function applyAborts(harness: Harness, ids: number[], context: Context): Promise<void> {
	for (const id of ids) await harness.abortTask(id as TaskId, context);
}

/**
 * Boot recovery: drop slots held by tasks that are no longer live, re-issue aborts for superseded actives
 * (an abort lost to a crash between commit and abortTask), then kick.
 */
export async function recoverOnBoot(
	harness: Harness,
	context: Context,
): Promise<{ freed: string[]; reAborted: number[] }> {
	const live = new Set((await harness.inspect(context)).tasks.map((t) => t.record.id as number));
	const freed: string[] = [];
	const reAborted: number[] = [];
	const slots = await harness.snapshot(SlotsDoc, context);
	for (const [taskId, pr] of Object.entries(slots?.held ?? {})) {
		if (!live.has(Number(taskId))) freed.push(`${taskId}:${pr}`);
		else {
			const state = await harness.snapshot(PrStateDoc, pr, context);
			if (state && (state.closed || (state.active && state.active.generation < state.generation)))
				reAborted.push(Number(taskId));
		}
	}
	await harness.commit(async (tx) => {
		const s = await tx.doc(SlotsDoc);
		for (const f of freed) {
			const [taskId, pr] = f.split(":") as [string, string];
			delete s.held[taskId];
			const st = await tx.doc(PrStateDoc, pr, null);
			if (st.active?.taskId === Number(taskId)) st.active = null;
		}
		await kick(tx, s);
	}, context);
	await applyAborts(harness, reAborted, context);
	return { freed, reAborted };
}
