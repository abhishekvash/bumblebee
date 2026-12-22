/**
 * Model access for in-process `pi-durable` conversations: subscription-only Claude Code CLI via vendored
 * `vendor/pi-claude-code`, and a ChatGPT/Codex subscription via pi-ai's `openai-codex`. External harnesses (`agy`, etc.) live in `src/harnesses/` and are configured in
 * `harnesses.yml`. Zero paid LLM API providers are registered.
 */
import { existsSync } from "node:fs";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { ProviderId } from "../config/constants.ts";
import type { Config } from "../config/env.ts";
import { log } from "../log.ts";
import { FileCredentialStore } from "./credential-store.ts";

export type { ProviderId };
export type ModelRef = { readonly provider: ProviderId; readonly modelId: string };

export async function createBumblebeeModels(config: Config): Promise<MutableModels> {
	const models = createModels({ credentials: new FileCredentialStore(config.paths.credentials) });
	// Vendored + compiled (see vendor/pi-claude-code/COMMIT). Subscription-only (never hits Anthropic paid API).
	if (existsSync(new URL("../../vendor/pi-claude-code/dist/provider.js", import.meta.url))) {
		const { createClaudeCodeProvider } = await import("../../vendor/pi-claude-code/dist/provider.js");
		models.setProvider(createClaudeCodeProvider());
	} else {
		log.warn("claude-code provider not built (vendor/pi-claude-code/dist); run `pnpm build:vendor`");
	}
	// OAuth-only (`bumblebee login openai-codex`): this provider has no API-key route to bill.
	models.setProvider(openaiCodexProvider());
	return models;
}
