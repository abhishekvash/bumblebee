/**
 * Run one reviewer subagent inside a task phase:
 *   1. create (or find, on rerun) a conversation owned by the task, configured with model/tier/tools/instructions;
 *   2. bind it to the worktree, submit the input with a stable requestId (idempotent across restarts);
 *   3. wait, collect `report_findings`, record usage, and release.
 * The admission controller wraps the whole run; failures are classified and may fall back to the next model.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Extension } from "@earendil-works/pi-durable";
import { type ConversationId, configure, type TaskRuntime, UsageDoc } from "@earendil-works/pi-durable";
import { commitValue } from "../durable/util.ts";
import type { ModelRef, Role } from "../models/index.ts";
import { services } from "../runtime.ts";
import { CODEMODE_HINT, CODEMODE_MODEL_TOOLS, codemodeEnabled, REVIEWER_CODEMODE } from "./codemode.ts";
import { bindReviewer, type ReadSpan, type ReportedFinding, ReviewerTools, unbindReviewer } from "./tools.ts";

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

export async function runSubagent(runtime: AnyRuntime, spec: SubagentSpec, context: Context): Promise<SubagentResult> {
	const { admission, log } = services();
	const tried = new Set<string>();
	for (let attempt = 0; attempt < 4; attempt++) {
		const pick = await admission.pick(spec.tier, tried);
		if ("unavailable" in pick) {
			// No cross-model fallback (user decision): wait for the role's model. Short cooldowns wait in-process;
			// long ones end the phase with a durable sleep (RetryLater → the task sleeps until retryAt and reruns).
			if (pick.retryAt !== undefined) {
				const wait = pick.retryAt - Date.now();
				if (wait <= 120_000) {
					await new Promise((r) => setTimeout(r, Math.max(1000, wait)));
					tried.clear();
					attempt--;
					continue;
				}
				throw new RetryLater(pick.retryAt, pick.unavailable);
			}
			return { status: "unavailable", detail: pick.unavailable };
		}
		const { model, fallback, thinking } = pick;
		tried.add(model.provider);
		const memoKey = `sub:${spec.key}:${attempt}`;
		// durable conversation id per (key, attempt): a rerun after a crash reuses it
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
		try {
			const result = await admission.with(
				model.provider,
				async () => {
					const conv = await runtime.conversation(conversationId as ConversationId, context);
					if (!conv) throw new Error(`subagent conversation ${conversationId} missing`);
					const sub = await conv.submit(
						{ type: "input", content: spec.input, requestId: `${spec.key}:${attempt}` },
						context,
					);
					return sub.wait(context);
				},
				runtime.signal,
			);
			const usage = await runtime.snapshot(UsageDoc, conversationId as ConversationId, context);
			const models = Object.values(usage?.models ?? {});
			const tokens = models.reduce((s, u) => s + u.totalTokens, 0);
			const usd = models.reduce((s, u) => s + u.cost.total, 0);
			if (result.status === "done") {
				admission.report(model.provider, { ok: true, usd });
				return {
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
				};
			}
			const reason = (result as { reason?: string; detail?: unknown }).reason ?? "unanswered";
			const detail = JSON.stringify((result as { detail?: unknown }).detail ?? "").slice(0, 400);
			const kind = admission.report(model.provider, { ok: false, message: `${reason} ${detail}` });
			log.warn({ key: spec.key, provider: model.provider, reason, kind }, "subagent unanswered");
			if (binding.reported)
				return {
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
				};
			if (kind === "rate_limit" || kind === "billing" || kind === "auth" || reason === "model_error") continue;
			return { status: "failed", detail: `${model.provider}/${model.modelId}: ${reason} ${detail}` };
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (runtime.signal.aborted) throw e;
			const kind = admission.report(model.provider, { ok: false, message: msg });
			log.warn({ key: spec.key, provider: model.provider, kind, msg }, "subagent error");
			if (kind === "rate_limit" || kind === "billing" || kind === "auth" || kind === "transient") continue;
			return { status: "failed", detail: msg };
		} finally {
			unbindReviewer(conversationId);
		}
	}
	return { status: "unavailable", detail: `all providers failed: ${[...tried].join(", ")}` };
}

/** Thrown when a role's model is cooling down for longer than an in-process wait; review phases turn it into a durable sleep. */
export class RetryLater extends Error {
	readonly retryAt: number;
	constructor(retryAt: number, reason: string) {
		super(`model unavailable until ${new Date(retryAt).toISOString()}: ${reason}`);
		this.retryAt = retryAt;
	}
}
