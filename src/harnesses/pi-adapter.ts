/**
 * In-process `pi-claude-code` harness adapter: runs subscription-only Claude Code CLI inside `pi-durable` with
 * Bumblebee's contained `read_file`/`grep`/`list_files` tools, `codemode` read batching, `ReadSpan[]` tracking,
 * `TurnRelay` prompt caching, and `isUsingOverage` billing guard.
 *
 * Uses ONE shared `PiHarnessTools` extension (`bb.harness.pi`) with a generic `submit_result` tool validated
 * directly against each request's Zod schema (eliminating 8 duplicate per-stage `pi-schema` extensions).
 */
import { existsSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { type ConversationId, configure, defineExtension, defineTool, UsageDoc } from "@earendil-works/pi-durable";
import { obj, unknown } from "@earendil-works/pi-schema";
import { z } from "zod";
import { CODEMODE_HINT, CODEMODE_MODEL_TOOLS, codemodeEnabled, REVIEWER_CODEMODE } from "../agents/codemode.ts";
import {
	bindReviewer,
	bindingOf,
	grepTool,
	listFilesTool,
	persistBinding,
	readFileTool,
	restoreBinding,
	unbindReviewer,
} from "../agents/tools.ts";
import { loadLocalConfig } from "../config/env.ts";
import { errorMessage, isRecord } from "../core/errors.ts";
import { type AnyRuntime, commitValue } from "../durable/util.ts";
import { classifyFailure, retryAfterHint } from "../models/admission.ts";
import { createBumblebeeModels } from "../models/index.ts";
import { services } from "../runtime.ts";
import type {
	HarnessAdapter,
	HarnessEntry,
	HarnessFailureKind,
	HarnessRequest,
	HarnessResult,
	ResolvedRoleHarness,
} from "./types.ts";

type SubmitBinding = {
	schema: z.ZodType<unknown>;
	allowedPaths?: ReadonlySet<string>;
	parsed?: unknown;
};

const submitBindings = new Map<ConversationId, SubmitBinding>();

const submitResultTool = defineTool({
	name: "submit_result",
	description:
		"Submit your final structured result matching the required JSON schema. Call exactly once, directly (not from a code mode script), then stop.",
	parameters: obj({
		result: unknown({ description: "JSON value matching the required output schema." }),
	}),
	execute: async (args, api, context) => {
		const sb = submitBindings.get(api.conversationId);
		const b = bindingOf(api.conversationId);
		if (!sb) {
			return { output: [{ type: "text", text: "internal error: no schema bound for conversation" }], isError: true };
		}
		let raw: unknown = args.result;
		if (typeof raw === "string") {
			try {
				raw = JSON.parse(raw);
			} catch {
				/* let Zod report the type mismatch */
			}
		}
		const parsed = sb.schema.safeParse(raw);
		if (!parsed.success) {
			return {
				output: [
					{
						type: "text",
						text: `invalid submit_result payload: ${parsed.error.message.slice(0, 600)}. Fix the fields and call submit_result again.`,
					},
				],
				isError: true,
			};
		}
		// Optional allowedPaths guard (used by focused checks to keep findings on matched files)
		if (sb.allowedPaths && isRecord(parsed.data) && Array.isArray(parsed.data.findings)) {
			const bad: string[] = [];
			for (const f of parsed.data.findings) {
				if (isRecord(f) && typeof f.path === "string") {
					const clean = f.path.replace(/^\.?\/+/, "");
					if (!sb.allowedPaths.has(clean)) bad.push(clean);
				}
			}
			if (bad.length > 0) {
				return {
					output: [
						{
							type: "text",
							text: `finding path(s) outside allowed files: ${[...new Set(bad)].slice(0, 10).join(", ")}. Remove or fix them and call submit_result again.`,
						},
					],
					isError: true,
				};
			}
		}
		sb.parsed = parsed.data;
		b.notes.push(parsed.data);
		b.reported = true;
		await persistBinding(api, context);
		return { output: [{ type: "text", text: "recorded result" }], control: { terminate: true } };
	},
});

export const PiHarnessTools = defineExtension({
	name: "bb.harness.pi",
	tools: [readFileTool, grepTool, listFilesTool, submitResultTool],
});

/**
 * Memoized create + configure of a task-owned conversation under a caller-supplied memo key.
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

/** Cumulative tokens a `pi-durable` conversation has used (subscription-only: zero per-call USD). */
export async function conversationUsage(
	runtime: AnyRuntime,
	conversationId: ConversationId,
	context: Context,
): Promise<{ tokens: number }> {
	const usage = await runtime.snapshot(UsageDoc, conversationId, context);
	const models = Object.entries(usage?.models ?? {});
	return { tokens: models.reduce((s, [, m]) => s + m.totalTokens, 0) };
}

/**
 * Run one conversation turn and report its outcome to the quota pool's admission controller at most once per requestId.
 */
export async function reportedTurn<T extends { status: string }>(
	runtime: AnyRuntime,
	pool: string,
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
			admission.report(pool, { ok: false, message: errorMessage(e) });
			await runtime.memo(marker, true, context);
		}
		throw e;
	}
	if (replayed) return result;
	if (result.status === "done") admission.report(pool, { ok: true });
	else {
		const raw: unknown = result;
		const reason = isRecord(raw) && typeof raw.reason === "string" ? raw.reason : "unanswered";
		const detail = isRecord(raw) && "detail" in raw ? JSON.stringify(raw.detail ?? "").slice(0, 400) : "";
		admission.report(pool, { ok: false, message: `${reason} ${detail}` });
	}
	await runtime.memo(marker, true, context);
	return result;
}

function mapPiFailure(reason: string, detail: string): HarnessFailureKind {
	const text = `${reason} ${detail}`;
	if (/turn_limit|max_turns/i.test(text)) return "turn_limit";
	const k = classifyFailure(text);
	if (k === "rate_limit" || k === "billing" || k === "auth" || k === "transient") return k;
	return "other";
}

function schemaPromptBlock(schema: z.ZodType<unknown>): string {
	const json = JSON.stringify(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }), null, 2);
	return `\n\n## Final Output\nWhen done, call \`submit_result\` directly (never from a \`codemode\` script) with \`result\` matching this exact JSON Schema:\n\`\`\`json\n${json}\n\`\`\``;
}

export const piClaudeCodeAdapter: HarnessAdapter = {
	kind: "pi-claude-code",
	tracksReads: true,

	async checkReady(_entry: HarnessEntry, _toolsDir?: string, modelsOverride?: MutableModels) {
		if (!existsSync(new URL("../../vendor/pi-claude-code/dist/provider.js", import.meta.url))) {
			return {
				ok: false,
				what: "vendored `pi-claude-code` provider is not built",
				fix: "run `pnpm build:vendor`",
			};
		}
		let models = modelsOverride;
		if (!models) {
			try {
				models = services().models;
			} catch {
				models = await createBumblebeeModels(loadLocalConfig());
			}
		}
		const ok = (await models.checkAuth("claude-code").catch(() => undefined)) !== undefined;
		if (!ok) {
			return {
				ok: false,
				what: "Claude Code CLI (`claude-code`) is not signed in",
				fix: "run `claude auth login`",
			};
		}
		return { ok: true };
	},

	async run<T>(
		runtime: AnyRuntime,
		req: HarnessRequest<T>,
		resolved: ResolvedRoleHarness,
		context: Context,
	): Promise<HarnessResult<T>> {
		const { models } = services();
		const modelId = resolved.model ?? "claude-opus-5-5";
		const authed = (await models.checkAuth("claude-code").catch(() => undefined)) !== undefined;
		if (!authed) {
			return {
				status: "unavailable",
				failureKind: "auth",
				detail: "claude-code: not configured (run `claude auth login`)",
			};
		}
		if (!models.getModel("claude-code", modelId)) {
			return {
				status: "unavailable",
				failureKind: "other",
				detail: `claude-code: model ${modelId} not available`,
			};
		}

		const fullInstructions =
			req.instructions + (codemodeEnabled() ? CODEMODE_HINT : "") + schemaPromptBlock(req.schema);
		const modelRef = { provider: "claude-code" as const, modelId };

		let conversationId: ConversationId;
		if (req.resumeSessionId && /^\d+$/.test(req.resumeSessionId)) {
			conversationId = Number(req.resumeSessionId) as ConversationId;
			// Refresh instructions and turn budget on resumed conversation between Turn 1 & Turn 2
			await commitValue(
				runtime,
				async (tx) => {
					await configure(tx, conversationId, {
						instructions: fullInstructions,
						maxTurns: req.maxTurns ?? 40,
					});
					return undefined;
				},
				context,
			);
		} else {
			conversationId = await ensureTaskConversation(
				runtime,
				`pi-conv:${req.key}`,
				{
					model: modelRef,
					thinkingLevel: resolved.effort,
					extensions: codemodeEnabled() ? [PiHarnessTools, REVIEWER_CODEMODE] : [PiHarnessTools],
					...(codemodeEnabled() ? { modelTools: CODEMODE_MODEL_TOOLS } : {}),
					instructions: fullInstructions,
					cwd: req.worktree,
					maxTurns: req.maxTurns ?? 40,
				},
				context,
			);
		}

		const binding = bindReviewer(conversationId, req.worktree, req.allowedPaths);
		if (req.onRead) binding.onRead = req.onRead;
		const sb: SubmitBinding = {
			schema: req.schema,
			...(req.allowedPaths ? { allowedPaths: req.allowedPaths } : {}),
		};
		submitBindings.set(conversationId, sb);

		const requestId = `pi-req:${req.key}`;
		await restoreBinding(runtime, conversationId, binding, requestId, context);

		try {
			const conv = await runtime.conversation(conversationId, context);
			if (!conv) {
				return { status: "failed", failureKind: "other", detail: `conversation ${conversationId} missing` };
			}
			const sub = await conv.submit({ type: "input", content: req.input, requestId }, context);
			const result = await sub.wait(context);
			const { tokens } = await conversationUsage(runtime, conversationId, context);

			const submitted = sb.parsed ?? binding.notes.at(-1);
			if (binding.reported && submitted !== undefined) {
				const parsed = req.schema.safeParse(submitted);
				if (parsed.success) {
					return {
						status: "done",
						data: parsed.data,
						harness: "pi-claude-code",
						model: modelId,
						tokens,
						reads: binding.reads,
						tracksReads: true,
						calls: binding.calls,
						sessionId: String(conversationId),
					};
				}
			}

			if (result.status === "done") {
				return {
					status: "failed",
					failureKind: "schema",
					detail: `pi-claude-code/${modelId}: ended without calling submit_result`,
				};
			}

			const reason = isRecord(result) && typeof result.reason === "string" ? result.reason : "unanswered";
			const rawDetail = isRecord(result) && "detail" in result ? result.detail : "";
			const detail = JSON.stringify(rawDetail ?? "").slice(0, 400);
			const kind = mapPiFailure(reason, detail);
			const retryAt = kind === "rate_limit" ? retryAfterHint(`${reason} ${detail}`, Date.now()) : undefined;
			return {
				status: kind === "auth" || kind === "billing" ? "unavailable" : "failed",
				failureKind: kind,
				detail: `pi-claude-code/${modelId}: ${reason} ${detail}`.trim(),
				...(retryAt !== undefined ? { retryAt } : {}),
			};
		} finally {
			submitBindings.delete(conversationId);
			unbindReviewer(conversationId);
		}
	},
};
