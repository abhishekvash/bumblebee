/**
 * Run one reviewer subagent inside a task phase:
 *   1. create (or find, on rerun) a conversation owned by the task, configured with model/tier/tools/instructions;
 *   2. bind it to the worktree, submit the input with a stable requestId (idempotent across restarts);
 *   3. wait, collect `report_findings`, record usage, and release.
 * The admission controller wraps the whole run; failures are classified and may fall back to the next model.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Extension } from "@earendil-works/pi-durable";
import { type ConversationId, configure, type TaskRuntime, UsageDoc } from "@earendil-works/pi-durable";
import { commitValue } from "../durable/util.ts";
import { ProviderCooling, RetryLater } from "../models/admission.ts";
import type { ModelRef, Role } from "../models/index.ts";
import { withTaskLimit } from "../models/task-limit.ts";
import { services } from "../runtime.ts";
import { CODEMODE_HINT, CODEMODE_MODEL_TOOLS, codemodeEnabled, REVIEWER_CODEMODE } from "./codemode.ts";
import {
	bindReviewer,
	type ReadSpan,
	type ReportedFinding,
	ReviewerTools,
	restoreBinding,
	unbindReviewer,
} from "./tools.ts";

export { RetryLater };

export type SubagentSpec = {
	/** Unique within the task (e.g. "group-3", "check-no-raw-sql"); used for the requestId and memo keys. */
	readonly key: string;
	readonly tier: Role;
	readonly instructions: string;
	readonly input: string;
	readonly worktree: string;
	readonly allowedPaths?: ReadonlySet<string>;
	readonly maxTurns?: number;
	/** Tool extension (default ReviewerTools). Its read tools must be read_file/grep/list_files for code mode. */
	readonly extension?: Extension;
};

export type SubagentResult =
	| {
			status: "done";
			findings: ReportedFinding[];
			model: ModelRef;
			fallback: boolean;
			usage: { tokens: number; usd: number };
			reported: boolean;
			notes: unknown[];
			/** Nested read_file/grep/list_files calls. */
			calls: number;
			reads: ReadSpan[];
			conversationId: number;
	  }
	| { status: "unavailable" | "failed"; detail: string };

// biome-ignore lint/suspicious/noExplicitAny: task runtime generics are irrelevant here
type AnyRuntime = TaskRuntime<any, any, any, any>;

/** Attempts per subagent run (model picks, including retries after a failure). */
const MAX_ATTEMPTS = 4;

export async function runSubagent(runtime: AnyRuntime, spec: SubagentSpec, context: Context): Promise<SubagentResult> {
	const { admission, log, dryRun } = services();
	const tried = new Set<string>();
	const used = new Set<string>();
	let lastError = "";
	// A transient failure (5xx, reset, timeout) retries the SAME provider once after a short backoff, so one blip doesn't
	// jump to the paid fallback (or end as "not configured" when there is none). A second transient failure on it
	// leaves it excluded: a provider that stays down then moves on to the next one in the chain, as before.
	const retriedTransient = new Set<string>();
	const retrySame = async (provider: string, attempt: number) => {
		if (retriedTransient.has(provider)) return;
		retriedTransient.add(provider);
		tried.delete(provider);
		// no wait after the last attempt: nothing follows it
		if (attempt < MAX_ATTEMPTS - 1) await sleep(2000 * (attempt + 1), undefined, { signal: runtime.signal });
	};
	// A request that SETTLED as a failure must not be replayed: its requestId is idempotent, so a rerun (after a
	// RetryLater sleep or a crash) would get the old failure back without calling the model, report it again and open
	// a fresh cooldown, forever. Each settled failure bumps a durable round, which is part of every key below; only
	// an interrupted or successful request is ever reused.
	// memos are write-once, so each failed round gets its own marker key; the current round is the first one without
	const failedKey = (n: number) => `sub:${spec.key}:failed:${n}`;
	let round = 0;
	while (await runtime.memo<boolean>(failedKey(round), context)) round++;
	const settledFailure = async () => {
		await runtime.memo(failedKey(round), true, context);
		round++;
	};
	// a rerun (phase rerun after a sleep or crash) of a subagent that already finished gets its result back as is:
	// no admission pick (it could be cooling down now), no slot, no second charge to the daily budget
	const doneKey = `sub:${spec.key}:result`;
	type Done = Extract<SubagentResult, { status: "done" }>;
	// biome-ignore lint/suspicious/noExplicitAny: a plain JSON object (findings, notes and reads are JSON already)
	const finished = (await runtime.memo<any>(doneKey, context)) as Done | undefined;
	if (finished) return finished;
	const done = async (r: Done) => {
		// biome-ignore lint/suspicious/noExplicitAny: see above
		await runtime.memo(doneKey, JSON.parse(JSON.stringify(r)) as any, context);
		return r;
	};
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const pick = await admission.pick(spec.tier, tried);
		if ("unavailable" in pick) {
			// No cross-model fallback (user decision): wait for the role's model. Short cooldowns wait in-process;
			// long ones end the phase with a durable sleep (RetryLater → the task sleeps until retryAt and reruns).
			if (pick.retryAt !== undefined) {
				const wait = pick.retryAt - Date.now();
				if (wait <= 120_000) {
					// abortable: a superseded review must not sleep on and then start another attempt
					await sleep(Math.max(1000, wait), undefined, { signal: runtime.signal });
					tried.clear();
					attempt--;
					continue;
				}
				throw new RetryLater(pick.retryAt, pick.unavailable);
			}
			return {
				status: "unavailable",
				detail: lastError ? `${pick.unavailable}; last: ${lastError}` : pick.unavailable,
			};
		}
		const { model, fallback, thinking } = pick;
		tried.add(model.provider);
		used.add(model.provider);
		// durable conversation id per (key, attempt, route): a rerun after a crash reuses it only when admission picked
		// the same provider and model again, so the conversation always runs on the route that was admitted
		const route = `${model.provider}/${model.modelId}`;
		const tag = round ? `${round}.${attempt}` : `${attempt}`;
		const memoKey = `sub:${spec.key}:${tag}:${route}`;
		const conversationId =
			(await runtime.memo<number>(memoKey, context)) ??
			(await runtime.memo<number>(
				memoKey,
				await commitValue(
					runtime,
					async (tx) => {
						const conv = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
						await configure(tx, conv.id, {
							model,
							thinkingLevel: thinking,
							extensions: codemodeEnabled()
								? [spec.extension ?? ReviewerTools, REVIEWER_CODEMODE]
								: [spec.extension ?? ReviewerTools],
							...(codemodeEnabled() ? { modelTools: CODEMODE_MODEL_TOOLS } : {}),
							instructions: codemodeEnabled() ? spec.instructions + CODEMODE_HINT : spec.instructions,
							cwd: spec.worktree,
							maxTurns: spec.maxTurns ?? 40,
						});
						return conv.id as number;
					},
					context,
				),
				context,
			));
		const binding = bindReviewer(conversationId, spec.worktree, spec.allowedPaths);
		// a rerun that reuses a finished request doesn't run the tools again: restore what they recorded
		const requestId = `${spec.key}:${tag}:${route}`;
		await restoreBinding(runtime, conversationId, binding, requestId, context);
		// --show-prompt: every subagent's prompt
		if (dryRun?.showPrompt)
			dryRun.sink("prompts", [{ key: spec.key, instructions: spec.instructions, input: spec.input }]);
		try {
			// the outcome is reported while the slot is still held, so a queued call sees a circuit this one opened
			// a forced review's task limit is taken first (one Opus conversation at a time), then the provider slot
			const { result, tokens, usd, kind, reason, detail } = await withTaskLimit(
				runtime.taskId as number,
				spec.tier,
				() =>
					admission.with(
						model.provider,
						async () => {
							const conv = await runtime.conversation(conversationId as ConversationId, context);
							if (!conv) throw new Error(`subagent conversation ${conversationId} missing`);
							const sub = await conv.submit({ type: "input", content: spec.input, requestId }, context);
							const result = await sub.wait(context);
							const usage = await runtime.snapshot(UsageDoc, conversationId as ConversationId, context);
							const models = Object.values(usage?.models ?? {});
							const tokens = models.reduce((s, u) => s + u.totalTokens, 0);
							const usd = models.reduce((s, u) => s + u.cost.total, 0);
							if (result.status === "done") {
								admission.report(model.provider, { ok: true, usd });
								return { result, tokens, usd, kind: undefined, reason: "", detail: "" };
							}
							const reason = (result as { reason?: string; detail?: unknown }).reason ?? "unanswered";
							const detail = JSON.stringify((result as { detail?: unknown }).detail ?? "").slice(0, 400);
							const kind = admission.report(model.provider, { ok: false, message: `${reason} ${detail}`, usd });
							return { result, tokens, usd, kind, reason, detail };
						},
						runtime.signal,
					),
			);
			// a clean exit without the structured report is not a review: it counts as a failed attempt
			if (result.status === "done" && binding.reported) {
				return done({
					status: "done",
					findings: binding.findings,
					model,
					fallback,
					usage: { tokens, usd },
					reported: binding.reported,
					notes: binding.notes,
					calls: binding.calls,
					reads: binding.reads,
					conversationId,
				});
			}
			if (result.status === "done") {
				await settledFailure();
				return { status: "failed", detail: `${route}: ended without submitting its report` };
			}
			log.warn({ key: spec.key, provider: model.provider, reason, kind }, "subagent unanswered");
			if (binding.reported)
				return done({
					status: "done",
					findings: binding.findings,
					model,
					fallback,
					usage: { tokens, usd },
					reported: true,
					notes: binding.notes,
					calls: binding.calls,
					reads: binding.reads,
					conversationId,
				});
			await settledFailure();
			lastError = `${route}: ${reason} ${detail}`;
			if (kind === "transient") {
				await retrySame(model.provider, attempt);
				continue;
			}
			if (kind === "rate_limit" || kind === "billing" || kind === "auth" || reason === "model_error") continue;
			return { status: "failed", detail: `${model.provider}/${model.modelId}: ${reason} ${detail}` };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (runtime.signal.aborted) throw e;
			// the circuit opened while this call queued, so the provider never ran: pick again without excluding it (pick
			// reports the cooldown when nothing else is usable)
			if (e instanceof ProviderCooling) {
				tried.delete(model.provider);
				continue;
			}
			const kind = admission.report(model.provider, { ok: false, message: msg });
			log.warn({ key: spec.key, provider: model.provider, kind, msg }, "subagent error");
			lastError = `${route}: ${msg.slice(0, 300)}`;
			if (kind === "transient") {
				await retrySame(model.provider, attempt);
				continue;
			}
			if (kind === "rate_limit" || kind === "billing" || kind === "auth") continue;
			return { status: "failed", detail: msg };
		} finally {
			unbindReviewer(conversationId);
		}
	}
	return {
		status: "unavailable",
		detail: `all attempts failed (${[...used].join(", ")})${lastError ? `; last: ${lastError}` : ""}`,
	};
}

/** Tokens and list-price USD a conversation has used so far (cumulative). */
export async function conversationUsage(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
	conversationId: number,
	context: Context,
): Promise<{ tokens: number; usd: number }> {
	const usage = await runtime.snapshot(UsageDoc, conversationId as ConversationId, context);
	const models = Object.values(
		(usage?.models ?? {}) as Record<string, { totalTokens: number; cost: { total: number } }>,
	);
	return { tokens: models.reduce((s, m) => s + m.totalTokens, 0), usd: models.reduce((s, m) => s + m.cost.total, 0) };
}

/**
 * Run one conversation turn and report its outcome to admission, as `runSubagent` does: spend counts toward the daily
 * API budget, and a rate-limit, billing or auth failure opens the provider's circuit. Errors are reported, then
 * rethrown. Call it inside `admission.with`, so a queued call sees a circuit this one opened.
 *
 * `requestId` is the turn's idempotent request id. A rerun that submits it again gets the old settled result back
 * without calling the model; reporting that again would re-open a stale cooldown (measured from now) and count the
 * conversation's spend twice. So each request is reported at most once (a durable marker; a crash between the report
 * and the marker reports it twice, once).
 */
export async function reportedTurn<T extends { status: string }>(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
	provider: string,
	conversationId: number,
	requestId: string,
	context: Context,
	turn: () => Promise<T>,
): Promise<T> {
	const { admission } = services();
	const marker = `reported:${requestId}`;
	const replayed = !!(await runtime.memo(marker, context));
	let result: T;
	try {
		result = await turn();
	} catch (e) {
		if (!runtime.signal?.aborted && !replayed) {
			admission.report(provider, { ok: false, message: e instanceof Error ? e.message : String(e) });
			await runtime.memo(marker, true, context);
		}
		throw e;
	}
	if (replayed) return result;
	const { usd } = await conversationUsage(runtime, conversationId, context);
	if (result.status === "done") admission.report(provider, { ok: true, usd });
	else {
		const r = result as { reason?: string; detail?: unknown };
		admission.report(provider, {
			ok: false,
			message: `${r.reason ?? "unanswered"} ${JSON.stringify(r.detail ?? "").slice(0, 400)}`,
			usd,
		});
	}
	await runtime.memo(marker, true, context);
	return result;
}

/**
 * Like `Promise.all`, but waits for every branch to settle before rethrowing the first error, so no sibling is still
 * using the worktree (or a model slot) when the phase ends, fails or goes to a durable sleep.
 */
export async function settleAll<T extends readonly unknown[]>(
	ps: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T> {
	const rs = await Promise.allSettled(ps);
	const bad = rs.find((r): r is PromiseRejectedResult => r.status === "rejected");
	if (bad) throw bad.reason;
	return rs.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Run `fn` over `items` with at most `n` in flight. After the first error no new item starts, and every running one
 * settles before the error is rethrown, so nothing keeps using the worktree once the phase ends or sleeps.
 */
export async function pool<T>(
	items: readonly T[],
	n: number,
	fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
	const queue = items.map((item, i) => ({ item, i }));
	let failed: { error: unknown } | undefined;
	const workers = Array.from({ length: Math.min(Math.max(1, n), queue.length) }, async () => {
		for (let job = queue.shift(); job && !failed; job = queue.shift()) {
			try {
				await fn(job.item, job.i);
			} catch (error) {
				failed ??= { error };
			}
		}
	});
	await Promise.all(workers);
	if (failed) throw failed.error;
}
