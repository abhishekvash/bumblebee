/**
 * In-process `pi-*` harness adapters: run a subscription-only provider inside `pi-durable` with Bumblebee's contained
 * `read_file`/`grep`/`list_files` tools, `codemode` read batching, and `ReadSpan[]` tracking.
 *   - `pi-claude-code`: Claude Code CLI (`TurnRelay` prompt caching, `isUsingOverage` billing guard);
 *   - `pi-codex`: ChatGPT/Codex subscription via pi-ai's `openai-codex`.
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
import { MODEL_DEFAULTS, type ProviderId } from "../config/constants.ts";
import { isRecord } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { type AnyRuntime, commitValue } from "../durable/util.ts";
import { classifyFailure, retryAfterHint } from "../models/admission.ts";
import type {
	HarnessAdapter,
	HarnessFailureKind,
	HarnessKind,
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

export type PiAdapterDeps = {
	readonly models: () => Promise<MutableModels> | MutableModels;
};

type PiAdapterSpec = {
	readonly kind: HarnessKind;
	readonly provider: ProviderId;
	readonly defaultModel: string;
	readonly signedOut: string;
	readonly loginFix: string;
	/** A setup problem to report before the login check. */
	readonly missing?: () => { what: string; fix: string } | undefined;
};

export function createPiClaudeCodeAdapter(deps: PiAdapterDeps): HarnessAdapter {
	return createPiAdapter(
		{
			kind: "pi-claude-code",
			provider: "claude-code",
			defaultModel: MODEL_DEFAULTS.opusModel,
			signedOut: "Claude Code CLI (`claude-code`) is not signed in",
			loginFix: "run `claude auth login`",
			missing: () =>
				existsSync(new URL("../../vendor/pi-claude-code/dist/provider.js", import.meta.url))
					? undefined
					: { what: "vendored `pi-claude-code` provider is not built", fix: "run `pnpm build:vendor`" },
		},
		deps,
	);
}

export function createPiCodexAdapter(deps: PiAdapterDeps): HarnessAdapter {
	return createPiAdapter(
		{
			kind: "pi-codex",
			provider: "openai-codex",
			defaultModel: MODEL_DEFAULTS.codexModel,
			signedOut: "ChatGPT/Codex subscription (`openai-codex`) is not signed in",
			loginFix: "run `bumblebee login openai-codex`",
		},
		deps,
	);
}

const AUTH_CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 90_000;

function createPiAdapter(spec: PiAdapterSpec, deps: PiAdapterDeps): HarnessAdapter {
	const { kind: harness, provider } = spec;
	/** Short-lived positive auth cache per `MutableModels` instance (Claude's check spawns `claude auth status`). */
	const authCheckedUntil = new WeakMap<MutableModels, number>();
	const refreshing = new WeakMap<MutableModels, Promise<unknown>>();
	const refresh = (models: MutableModels) => {
		const pending =
			refreshing.get(models) ??
			models
				.refresh({ allowNetwork: true, providers: [provider], signal: AbortSignal.timeout(20_000) })
				.finally(() => refreshing.delete(models));
		refreshing.set(models, pending);
		return pending;
	};
	/** The built-in catalog lags the vendor's: a model missing from it is looked up in the account's live one. */
	const findModel = async (models: MutableModels, id: string) => {
		const known = models.getModel(provider, id);
		if (known) return known;
		await refresh(models);
		return models.getModel(provider, id);
	};
	return {
		kind: harness,
		tracksReads: true,

		async checkReady() {
			const missing = spec.missing?.();
			if (missing) return { ok: false, ...missing };
			const models = await deps.models();
			const ok = (await models.checkAuth(provider).catch(() => undefined)) !== undefined;
			if (!ok) {
				authCheckedUntil.delete(models);
				return { ok: false, what: spec.signedOut, fix: spec.loginFix };
			}
			authCheckedUntil.set(models, Date.now() + AUTH_CACHE_TTL_MS);
			return { ok: true };
		},

		async listModels() {
			const models = await deps.models();
			await refresh(models);
			// `default` is an alias that changes model on its own: a review should name what it ran on
			return (await models.getAvailable(provider))
				.filter((m) => m.id !== "default")
				.map((m) => ({ id: m.id, label: m.name }));
		},

		async probe(_entry, modelId) {
			const models = await deps.models();
			const model = await findModel(models, modelId);
			if (!model) {
				return {
					ok: false,
					what: `${provider}: model ${modelId} is not available`,
					fix: "update the CLI, or pick another model",
				};
			}
			const reply = await models.completeSimple(
				model,
				{ messages: [{ role: "user", content: "Reply with the single word OK.", timestamp: Date.now() }] },
				{ signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
			);
			if (reply.stopReason !== "error" && reply.stopReason !== "aborted") return { ok: true };
			const why = redactSecrets(reply.errorMessage ?? reply.stopReason).slice(0, 300);
			return { ok: false, what: `${provider}/${modelId}: ${why}`, fix: spec.loginFix };
		},

		async run<T>(
			runtime: AnyRuntime,
			req: HarnessRequest<T>,
			resolved: ResolvedRoleHarness,
			context: Context,
		): Promise<HarnessResult<T>> {
			const models = await deps.models();
			const modelId = resolved.model ?? spec.defaultModel;
			const cachedAuth = (authCheckedUntil.get(models) ?? 0) > Date.now();
			const authed = cachedAuth || (await models.checkAuth(provider).catch(() => undefined)) !== undefined;
			if (!authed) {
				authCheckedUntil.delete(models);
				return {
					status: "unavailable",
					failureKind: "auth",
					detail: `${provider}: not configured (${spec.loginFix})`,
				};
			}
			if (!cachedAuth) authCheckedUntil.set(models, Date.now() + AUTH_CACHE_TTL_MS);
			if (!(await findModel(models, modelId))) {
				return {
					status: "unavailable",
					failureKind: "other",
					detail: `${provider}: model ${modelId} not available`,
				};
			}

			const fullInstructions =
				req.instructions + (codemodeEnabled() ? CODEMODE_HINT : "") + schemaPromptBlock(req.schema);
			const modelRef = { provider, modelId };

			const conversationId = await ensureTaskConversation(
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
							harness,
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
						detail: `${harness}/${modelId}: ended without calling submit_result`,
					};
				}

				const reason = isRecord(result) && typeof result.reason === "string" ? result.reason : "unanswered";
				const rawDetail = isRecord(result) && "detail" in result ? result.detail : "";
				const detail = JSON.stringify(rawDetail ?? "").slice(0, 400);
				const kind = mapPiFailure(reason, detail);
				if (kind === "auth") authCheckedUntil.delete(models);
				const retryAt = kind === "rate_limit" ? retryAfterHint(`${reason} ${detail}`, Date.now()) : undefined;
				return {
					status: kind === "auth" || kind === "billing" ? "unavailable" : "failed",
					failureKind: kind,
					detail: `${harness}/${modelId}: ${reason} ${detail}`.trim(),
					...(retryAt !== undefined ? { retryAt } : {}),
				};
			} finally {
				submitBindings.delete(conversationId);
				unbindReviewer(conversationId);
			}
		},
	};
}
