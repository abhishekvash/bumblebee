/**
 * Model access: one pi-ai `Models` with the subscription providers (Codex OAuth, Claude Code CLI) and API-key
 * fallbacks, backed by the file credential store. Tiers map to ordered model chains; the admission controller (M2)
 * walks a chain on rate-limit/billing errors.
 */
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Config } from "../config/env.ts";
import { FileCredentialStore } from "./credential-store.ts";

export type ModelRef = { readonly provider: string; readonly modelId: string };
export type Tier = "deep" | "fast";

/** Default chains; overridable via config later. First available wins. */
export const TIERS: Record<Tier, readonly ModelRef[]> = {
	deep: [
		{ provider: "openai-codex", modelId: "gpt-6.1-sol" },
		{ provider: "claude-code", modelId: "claude-sonnet-5" },
		{ provider: "openai", modelId: "gpt-6.1-sol" },
		{ provider: "anthropic", modelId: "claude-sonnet-5" },
	],
	fast: [
		{ provider: "openai-codex", modelId: "gpt-6.1-terra" },
		{ provider: "claude-code", modelId: "claude-sonnet-5" },
		{ provider: "openai", modelId: "gpt-6.1-terra" },
	],
};

export async function createBumblebeeModels(config: Config): Promise<MutableModels> {
	const models = createModels({ credentials: new FileCredentialStore(config.paths.credentials) });
	models.setProvider(openaiCodexProvider());
	models.setProvider(openaiProvider());
	models.setProvider(anthropicProvider());
	try {
		// Vendored + compiled (see vendor/pi-claude-code/COMMIT). Optional: absent dist just disables the route.
		const { createClaudeCodeProvider } = await import("../../vendor/pi-claude-code/dist/provider.js");
		models.setProvider(createClaudeCodeProvider());
	} catch {
		// claude-code provider not built; Claude falls back to the anthropic API-key provider.
	}
	return models;
}

/** Providers the operator can log into from the CLI (OAuth/device flows). */
export const LOGIN_PROVIDERS = ["openai-codex"] as const;
