/**
 * Model access: one pi-ai `Models` with the subscription providers (Codex OAuth, Claude Code CLI) and API-key
 * providers, backed by the file credential store.
 *
 * Roles:
 *   Opus 5.5:           verifier (medium), hunter (high) and consolidator in the funnel; deep focused checks (`main`)
 *                       and replies (medium).
 *   Sol 6.2 (high):     native OCR review (funnel stage 1) and design review.
 *   Astra 6.2:          in the Codex catalog for overrides; no role uses it by default.
 *   Sol 6.1 (high):     focused checks (custom agents).
 * No cross-model fallback: when a role's model is rate-limited the work waits and retries (admission controller).
 * The only alternative per role is the SAME model on its paid API key, used only under a daily spend ceiling.
 */
import { existsSync } from "node:fs";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
	ATLAS_DEFAULTS,
	LOGIN_PROVIDERS,
	MODEL_DEFAULTS,
	type ProviderId,
	type VendorMode,
} from "../config/constants.ts";
import type { Config, ModelConfig } from "../config/env.ts";
import { FileCredentialStore } from "./credential-store.ts";

export { LOGIN_PROVIDERS, type ProviderId };

export type ModelRef = { readonly provider: ProviderId; readonly modelId: string };
export type Role =
	| "main"
	| "design"
	| "reply"
	| "check"
	| "verify"
	| "hunt"
	| "consolidate"
	| "describe"
	| "ocr"
	| "atlas";
export type RoleSpec = {
	readonly chain: readonly [ModelRef, ...ModelRef[]];
	readonly thinking: ModelThinkingLevel;
	readonly label: string;
};

/** Pure role-chain builder (no global env reads), so tests and runtime share identical resolution. */
export function buildRoles(cfg?: Partial<ModelConfig>): Record<Role, RoleSpec> {
	const opusModel = cfg?.opusModel ?? MODEL_DEFAULTS.opusModel;
	const solModel = cfg?.solModel ?? MODEL_DEFAULTS.solModel;
	const designProvider = cfg?.designProvider ?? MODEL_DEFAULTS.designProvider;
	const designModel = cfg?.designModel ?? MODEL_DEFAULTS.designModel;
	const designEffort = cfg?.designEffort ?? MODEL_DEFAULTS.designEffort;
	const ocrModel = cfg?.ocrModel ?? MODEL_DEFAULTS.ocrModel;
	const ocrEffort = cfg?.ocrEffort ?? MODEL_DEFAULTS.ocrEffort;
	const atlasEffort = cfg?.atlasEffort ?? ATLAS_DEFAULTS.effort;

	// each vendor's mode picks its route: the login, the API key, or the login with the key as fallback
	const chainFor = (
		mode: VendorMode,
		login: ProviderId,
		api: ProviderId,
		modelId: string,
	): readonly [ModelRef, ...ModelRef[]] =>
		mode === "subscription"
			? [{ provider: login, modelId }]
			: mode === "api"
				? [{ provider: api, modelId }]
				: [
						{ provider: login, modelId },
						{ provider: api, modelId },
					];
	const anthropicMode = cfg?.anthropicMode ?? "auto";
	const opus = chainFor(anthropicMode, "claude-code", "anthropic", opusModel);
	const sol = chainFor(cfg?.openaiMode ?? "auto", "openai-codex", "openai", solModel);
	// Atlas editor defaults to subscription-only Opus so background merge updates never drain paid review API credit.
	const atlasChain: readonly [ModelRef, ...ModelRef[]] = cfg?.atlasProvider
		? [
				{
					provider: cfg.atlasProvider,
					modelId:
						cfg.atlasModel ??
						(cfg.atlasProvider === "openai-codex" || cfg.atlasProvider === "openai" ? solModel : opusModel),
				},
			]
		: [{ provider: anthropicMode === "api" ? "anthropic" : "claude-code", modelId: cfg?.atlasModel ?? opusModel }];

	return {
		main: { chain: opus, thinking: "medium", label: "Opus · main review" },
		design: {
			chain: [{ provider: designProvider, modelId: designModel }],
			thinking: designEffort,
			label: "Sol · design review",
		},
		verify: { chain: opus, thinking: "medium", label: "Opus · verifier" },
		hunt: { chain: opus, thinking: "high", label: "Opus · hunter" },
		consolidate: { chain: opus, thinking: "medium", label: "Opus · consolidator" },
		describe: { chain: opus, thinking: "medium", label: "Opus · PR overview" },
		ocr: {
			chain: [{ provider: "openai-codex", modelId: ocrModel }],
			thinking: ocrEffort,
			label: "native OCR review",
		},
		reply: { chain: opus, thinking: "medium", label: "Opus · replies" },
		check: { chain: sol, thinking: "high", label: "Sol high · focused checks" },
		atlas: { chain: atlasChain, thinking: atlasEffort, label: "Opus · atlas editor" },
	};
}

/** Default role table for pure callers / tests without a booted `Config`. */
export const DEFAULT_ROLES: Record<Role, RoleSpec> = buildRoles();

export async function createBumblebeeModels(config: Config): Promise<MutableModels> {
	const models = createModels({ credentials: new FileCredentialStore(config.paths.credentials) });
	const astraId = config.models.astraModel;
	models.setProvider(withNewerCodexModels(openaiCodexProvider(), astraId));
	models.setProvider(withNewerCodexModels(openaiProvider(), astraId));
	models.setProvider(anthropicProvider());
	// Vendored + compiled (see vendor/pi-claude-code/COMMIT). Optional: an unbuilt dist just disables the route (Opus
	// then needs ANTHROPIC_API_KEY). Any other failure (a broken import, a throwing constructor) is surfaced.
	if (existsSync(new URL("../../vendor/pi-claude-code/dist/provider.js", import.meta.url))) {
		const { createClaudeCodeProvider } = await import("../../vendor/pi-claude-code/dist/provider.js");
		models.setProvider(createClaudeCodeProvider());
	} else console.error("claude-code provider not built (vendor/pi-claude-code/dist); Opus uses the API route only");
	return models;
}

/**
 * pi-ai 1.5.2's Codex catalog predates gpt-6.2-sol and gpt-6.2-astra (the backend serves both; native OCR uses them).
 * Add each as a copy of its predecessor's entry so the subscription route can address it. No-op once the catalog has it.
 */
function withNewerCodexModels<P extends ReturnType<typeof openaiCodexProvider> | ReturnType<typeof openaiProvider>>(
	p: P,
	astraId: string,
): P {
	const newer: readonly [id: string, template: string][] = [
		["gpt-6.2-sol", "gpt-6.1-sol"],
		[astraId, "gpt-6-astra"],
	];
	const known = p.getModels();
	const extra = newer
		.filter(([id]) => !known.some((m) => m.id === id))
		.flatMap(([id, tmpl]) => {
			const t = known.find((m) => m.id === tmpl);
			return t ? [{ ...t, id, name: id }] : [];
		});
	if (extra.length === 0) return p;
	return {
		...p,
		getModels: () => [...p.getModels(), ...extra],
		getAllModels: () => [...(p.getAllModels?.() ?? p.getModels()), ...extra],
	};
}
