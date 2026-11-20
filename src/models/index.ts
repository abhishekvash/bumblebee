/**
 * Model access: one pi-ai `Models` with the subscription providers (Codex OAuth, Claude Code CLI) and API-key
 * providers, backed by the file credential store.
 *
 * Roles (user decision, 2026-11-20): exactly two models.
 *   Opus 5.5 (medium): main review, design review, lead (cross-file), replies.
 *   Sol 6.1 (high):    OCR-driven batch reviewers, focused checks (custom agents).
 * No cross-model fallback: when a role's model is rate-limited the work waits and retries (admission controller).
 * The only alternative per role is the SAME model on its paid API key, used only under a daily spend ceiling.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Config } from "../config/env.ts";
import { FileCredentialStore } from "./credential-store.ts";

export type ModelRef = { readonly provider: string; readonly modelId: string };
export type Role = "main" | "design" | "lead" | "reply" | "batch" | "check";
export type RoleSpec = {
	readonly chain: readonly ModelRef[];
	readonly thinking: ModelThinkingLevel;
	readonly label: string;
};

const OPUS: readonly ModelRef[] = [
	{ provider: "claude-code", modelId: process.env.BB_OPUS_MODEL ?? "claude-opus-5-5" },
	{ provider: "anthropic", modelId: process.env.BB_OPUS_MODEL ?? "claude-opus-5-5" },
];
const SOL: readonly ModelRef[] = [
	{ provider: "openai-codex", modelId: process.env.BB_SOL_MODEL ?? "gpt-6.1-sol" },
	{ provider: "openai", modelId: process.env.BB_SOL_MODEL ?? "gpt-6.1-sol" },
];

export const ROLES: Record<Role, RoleSpec> = {
	main: { chain: OPUS, thinking: "medium", label: "Opus · main review" },
	design: { chain: OPUS, thinking: "medium", label: "Opus · design review" },
	lead: { chain: OPUS, thinking: "medium", label: "Opus · lead" },
	reply: { chain: OPUS, thinking: "medium", label: "Opus · replies" },
	batch: { chain: SOL, thinking: "high", label: "Sol high · OCR batches" },
	check: { chain: SOL, thinking: "high", label: "Sol high · focused checks" },
};

/** Back-compat for config/check frontmatter that still says deep/fast. */
export type Tier = Role;
export function roleFor(x: string | undefined, fallback: Role): Role {
	return x && x in ROLES ? (x as Role) : fallback;
}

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
		// claude-code provider not built; Opus then needs ANTHROPIC_API_KEY.
	}
	return models;
}

/** Providers the operator can log into from the CLI (OAuth/device flows). */
export const LOGIN_PROVIDERS = ["openai-codex"] as const;
