/**
 * Run one reviewer subagent inside a task phase:
 *   1. create (or find, on rerun) a conversation owned by the task, configured with model/tier/tools/instructions;
 *   2. bind it to the worktree, submit the input with a stable requestId (idempotent across restarts);
 *   3. wait, collect `report_findings`, record usage, and release.
 * The admission controller wraps the whole run; failures are classified and may fall back to the next model.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Extension, JsonObject } from "@earendil-works/pi-durable";
import { type ConversationId, configure, UsageDoc } from "@earendil-works/pi-durable";
import { z } from "zod";
import { PROVIDER_IDS, type ProviderId } from "../config/constants.ts";
import { errorMessage, isRecord } from "../core/errors.ts";
import { carriedSubagent, remember } from "../durable/carry.ts";
import { type AnyRuntime, commitValue } from "../durable/util.ts";
import { billedPerCall, IN_PROCESS_WAIT_MS, ProviderCooling, RetryLater } from "../models/admission.ts";
import type { ModelRef, Role } from "../models/index.ts";
import { withTaskLimit } from "../models/task-limit.ts";
import { type JobHandle, type JobSource, progressJob, progressWait } from "../review/progress.ts";
import { services } from "../runtime.ts";
import { CODEMODE_HINT, CODEMODE_MODEL_TOOLS, codemodeEnabled, REVIEWER_CODEMODE } from "./codemode.ts";
import {
	bindReviewer,
	type ReadSpan,
	ReadSpanSchema,
	type ReportedFinding,
	ReportedFindingSchema,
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
	/** How many findings a finished run reported, when its tools don't use report_findings (live progress only). */
	readonly found?: (r: SubagentDone) => number;
};

export type SubagentDone = {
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
	conversationId: ConversationId;
};

export type SubagentResult = SubagentDone | { status: "unavailable" | "failed"; detail: string };

const SubagentDoneSchema = z.object({
	status: z.literal("done"),
	findings: z.array(ReportedFindingSchema),
	model: z.object({ provider: z.enum(PROVIDER_IDS), modelId: z.string() }),
	fallback: z.boolean(),
	usage: z.object({ tokens: z.number(), usd: z.number() }),
	reported: z.boolean(),
	notes: z.array(z.unknown()),
	calls: z.number(),
	reads: z.array(ReadSpanSchema),
	conversationId: z.number(),
});

export function parseSubagentDone(raw: unknown): SubagentDone | undefined {
	if (raw === undefined) return undefined;
	const parsed = SubagentDoneSchema.safeParse(raw);
	if (!parsed.success) throw new Error(`corrupt subagent result memo: ${parsed.error.message}`);
	const d = parsed.data;
	return {
		status: "done",
		findings: d.findings.map((f) => ({
			path: f.path,
			startLine: f.startLine,
			endLine: f.endLine,
			severity: f.severity,
			category: f.category,
			title: f.title,
			body: f.body,
			...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
			...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
		})),
		model: d.model,
		fallback: d.fallback,
		// a result stored before cost meant "billed" holds list price for a subscription's calls too: billed only
		usage: { tokens: d.usage.tokens, usd: billedPerCall(d.model.provider) ? d.usage.usd : 0 },
		reported: d.reported,
		notes: d.notes,
		calls: d.calls,
		reads: d.reads,
		conversationId: d.conversationId as ConversationId,
	};
}

/** Attempts per subagent run (model picks, including retries after a failure). */
const MAX_ATTEMPTS = 4;
/** Times a run may find its provider's circuit opened while it queued, without that counting as an attempt. */
const MAX_COOLING_WAITS = 12;

export async function runSubagent(runtime: AnyRuntime, spec: SubagentSpec, context: Context): Promise<SubagentResult> {
	// live progress (src/review/progress.ts): one job per key, settled however the run ends; a run that throws (a
	// durable wait for a model, a cancel) ends the phase, so it's left as it was
	const job = progressJob(spec.key);
	let source: JobSource = "ran";
	const r = await runOnce(runtime, spec, context, job, (s) => {
		source = s;
	});
	job.settle(
		r.status,
		r.status === "done" ? { source, usd: r.usage.usd, findings: spec.found?.(r) ?? r.findings.length } : { source },
	);
	return r;
}

async function runOnce(
	runtime: AnyRuntime,
	spec: SubagentSpec,
	context: Context,
	job: JobHandle,
	reusedFrom: (s: JobSource) => void,
): Promise<SubagentResult> {
	const { admission, log } = services();
	const tried = new Set<ProviderId>();
	let cooled = 0;
	const used = new Set<ProviderId>();
	let lastError = "";
	// A transient failure (5xx, reset, timeout) retries the SAME provider once after a short backoff, so one blip doesn't
	// jump to the paid fallback (or end as "not configured" when there is none). A second transient failure on it
	// leaves it excluded: a provider that stays down then moves on to the next one in the chain, as before.
	const retriedTransient = new Set<ProviderId>();
	const retrySame = async (provider: ProviderId, attempt: number) => {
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
	const finished = parseSubagentDone(await runtime.memo(doneKey, context));
	if (finished) {
		reusedFrom("replayed");
		return finished;
	}
	const done = async (r: SubagentDone): Promise<SubagentDone> => {
		const json = JSON.parse(JSON.stringify(r)) as JsonObject;
		await runtime.memo(doneKey, json, context);
		// a review that has to stop for a model hands its finished runs to its re-review (src/durable/carry.ts)
		await remember(runtime, spec.key, json, context);
		return r;
	};
	// the same run, finished by the rate-limited review this one replaces: reuse it
	const carried = parseSubagentDone(carriedSubagent(runtime.taskId, spec.key));
	if (carried) {
		reusedFrom("carried");
		return done(carried);
	}
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		const pick = await admission.pick(spec.tier, tried);
		if ("unavailable" in pick) {
			// No cross-model fallback: wait for the role's model. Short cooldowns wait in-process;
			// long ones end the phase with a durable sleep (RetryLater → the task sleeps until retryAt and reruns).
			if (pick.retryAt !== undefined) {
				const wait = pick.retryAt - Date.now();
				if (wait <= IN_PROCESS_WAIT_MS) {
					// abortable: a superseded review must not sleep on and then start another attempt
					job.waiting();
					const resume = progressWait(pick.unavailable, pick.retryAt);
					try {
						await sleep(Math.max(1000, wait), undefined, { signal: runtime.signal });
					} finally {
						resume();
					}
					tried.clear();
					attempt--;
					continue;
				}
				throw new RetryLater(pick.retryAt, pick.unavailable, pick.model ? { model: pick.model } : {});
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
		const conversationId = await ensureTaskConversation(
			runtime,
			memoKey,
			{
				model,
				thinkingLevel: thinking,
				extensions: codemodeEnabled()
					? [spec.extension ?? ReviewerTools, REVIEWER_CODEMODE]
					: [spec.extension ?? ReviewerTools],
				...(codemodeEnabled() ? { modelTools: CODEMODE_MODEL_TOOLS } : {}),
				instructions: codemodeEnabled() ? spec.instructions + CODEMODE_HINT : spec.instructions,
				cwd: spec.worktree,
				maxTurns: spec.maxTurns ?? 40,
			},
			context,
		);
		const binding = bindReviewer(conversationId, spec.worktree, spec.allowedPaths);
		binding.onRead = job.activity;
		// a rerun that reuses a finished request doesn't run the tools again: restore what they recorded
		const requestId = `${spec.key}:${tag}:${route}`;
		await restoreBinding(runtime, conversationId, binding, requestId, context);
		try {
			// the outcome is reported while the slot is still held, so a queued call sees a circuit this one opened
			// a forced review's task limit is taken first (one Opus conversation at a time), then the provider slot
			const { result, tokens, usd, kind, reason, detail } = await withTaskLimit(runtime.taskId, spec.tier, () =>
				admission.with(
					model.provider,
					async () => {
						job.running();
						const conv = await runtime.conversation(conversationId, context);
						if (!conv) throw new Error(`subagent conversation ${conversationId} missing`);
						const sub = await conv.submit({ type: "input", content: spec.input, requestId }, context);
						const result = await sub.wait(context);
						const { tokens, usd } = await conversationUsage(runtime, conversationId, context);
						if (result.status === "done") {
							admission.report(model.provider, { ok: true, usd });
							return { result, tokens, usd, kind: undefined, reason: "", detail: "" };
						}
						const reason = isRecord(result) && typeof result.reason === "string" ? result.reason : "unanswered";
						const rawDetail = isRecord(result) && "detail" in result ? result.detail : "";
						const detail = JSON.stringify(rawDetail ?? "").slice(0, 400);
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
		} catch (e: unknown) {
			const msg = errorMessage(e);
			if (runtime.signal.aborted) throw e;
			// the circuit opened while this call queued, so the provider never ran: pick again without excluding it (pick
			// reports the cooldown when nothing else is usable)
			if (e instanceof ProviderCooling) {
				tried.delete(model.provider);
				// the model never ran: not an attempt (bounded, so a provider that keeps cooling can't loop forever)
				if (cooled++ < MAX_COOLING_WAITS) attempt--;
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

/**
 * Memoized create + configure of a task-owned conversation under a caller-supplied memo key (byte-identical keys
 * preserve durability across restarts).
 */
export async function ensureTaskConversation(
	runtime: AnyRuntime,
	memoKey: string,
	config: Parameters<typeof configure>[2],
	context: Context,
): Promise<ConversationId> {
	const existing = await runtime.memo<number>(memoKey, context);
	if (existing !== undefined) return existing as ConversationId;
	const created = await commitValue(
		runtime,
		async (tx) => {
			const conv = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
			await configure(tx, conv.id, config);
			return conv.id;
		},
		context,
	);
	const winner = await runtime.memo<number>(memoKey, created, context);
	return (winner ?? created) as ConversationId;
}

/**
 * Tokens a conversation has used so far (cumulative), and what it was billed: list-price USD of its calls on an API key.
 * Calls on a subscription login cost nothing per call, so they add tokens but no USD (a cost shown for them would be
 * made up).
 */
export async function conversationUsage(
	runtime: AnyRuntime,
	conversationId: ConversationId,
	context: Context,
): Promise<{ tokens: number; usd: number }> {
	const usage = await runtime.snapshot(UsageDoc, conversationId, context);
	const models = Object.entries(usage?.models ?? {});
	return {
		tokens: models.reduce((s, [, m]) => s + m.totalTokens, 0),
		usd: models.reduce((s, [key, m]) => s + (billedPerCall(key.split("/")[0] ?? "") ? m.cost.total : 0), 0),
	};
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
	runtime: AnyRuntime,
	provider: ProviderId,
	conversationId: ConversationId,
	requestId: string,
	context: Context,
	turn: () => Promise<T>,
): Promise<T> {
	const { admission } = services();
	const marker = `reported:${requestId}`;
	const replayed = Boolean(await runtime.memo(marker, context));
	let result: T;
	try {
		result = await turn();
	} catch (e: unknown) {
		if (!runtime.signal?.aborted && !replayed) {
			admission.report(provider, { ok: false, message: errorMessage(e) });
			await runtime.memo(marker, true, context);
		}
		throw e;
	}
	if (replayed) return result;
	const { usd } = await conversationUsage(runtime, conversationId, context);
	if (result.status === "done") admission.report(provider, { ok: true, usd });
	else {
		const raw: unknown = result;
		const reason = isRecord(raw) && typeof raw.reason === "string" ? raw.reason : "unanswered";
		const detail = isRecord(raw) && "detail" in raw ? JSON.stringify(raw.detail ?? "").slice(0, 400) : "";
		admission.report(provider, {
			ok: false,
			message: `${reason} ${detail}`,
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
export async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
	const list: Promise<unknown>[] = [...ps];
	const rs = await Promise.allSettled(list);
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
			} catch (error: unknown) {
				failed ??= { error };
			}
		}
	});
	await Promise.all(workers);
	if (failed) throw failed.error;
}
