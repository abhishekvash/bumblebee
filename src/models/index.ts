/**
 * Model access: one pi-ai `Models` with the subscription providers (Codex OAuth, Claude Code CLI) and API-key
 * providers, backed by the file credential store.
 *
 * Roles (user decisions, 2026-11-20):
 *   Opus 5.5:           verifier (medium) and hunter (high) in the funnel; main review, lead, replies (medium).
 *   Sol 6.2 (high):     native OCR review (funnel stage 1; BB_OCR_MODEL / BB_OCR_EFFORT) and design review
 *                       (BB_DESIGN_MODEL / BB_DESIGN_EFFORT). Both are subscription-only (no paid route).
 *   Astra 6.2:          in the Codex catalog (BB_ASTRA_MODEL) for overrides; no role uses it by default.
 *   Sol 6.1 (high):     focused checks (custom agents), legacy OCR batch reviewers.
 * No cross-model fallback: when a role's model is rate-limited the work waits and retries (admission controller).
 * The only alternative per role is the SAME model on its paid API key, used only under a daily spend ceiling.
 */
import { existsSync } from "node:fs";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Config } from "../config/env.ts";
import { FileCredentialStore } from "./credential-store.ts";

export type ModelRef = { readonly provider: string; readonly modelId: string };
export type Role = "main" | "design" | "lead" | "reply" | "batch" | "check" | "verify" | "hunt" | "consolidate" | "ocr";
export type RoleSpec = {
	readonly chain: readonly ModelRef[];
	readonly thinking: ModelThinkingLevel;
	readonly label: string;
};

const OPUS: readonly ModelRef[] = [
	{ provider: "claude-code", modelId: process.env.BB_OPUS_MODEL ?? "claude-opus-5-5" },
	{ provider: "anthropic", modelId: process.env.BB_OPUS_MODEL ?? "claude-opus-5-5" },
];
export const ASTRA_ID = process.env.BB_ASTRA_MODEL ?? "gpt-6.2-astra";
const SOL: readonly ModelRef[] = [
	{ provider: "openai-codex", modelId: process.env.BB_SOL_MODEL ?? "gpt-6.1-sol" },
	{ provider: "openai", modelId: process.env.BB_SOL_MODEL ?? "gpt-6.1-sol" },
];

const THINKING = new Set<ModelThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
/** A thinking level from the environment, validated at startup (a typo would otherwise break every review stage). */
function thinkingFrom(name: string, fallback: ModelThinkingLevel): ModelThinkingLevel {
	const v = process.env[name];
	if (v === undefined || v === "") return fallback;
	if (!THINKING.has(v as ModelThinkingLevel))
		throw new Error(`${name}=${v} is not a thinking level (${[...THINKING].join(", ")})`);
	return v as ModelThinkingLevel;
}

export const ROLES: Record<Role, RoleSpec> = {
	main: { chain: OPUS, thinking: "medium", label: "Opus · main review" },
	design: {
		// BB_DESIGN_PROVIDER=openai routes design review to the paid API (same model) instead of the Codex login
		chain: [
			{
				provider: process.env.BB_DESIGN_PROVIDER ?? "openai-codex",
				modelId: process.env.BB_DESIGN_MODEL ?? "gpt-6.2-sol",
			},
		],
		thinking: thinkingFrom("BB_DESIGN_EFFORT", "high"),
		label: "Sol · design review",
	},
	verify: { chain: OPUS, thinking: "medium", label: "Opus · verifier" },
	hunt: { chain: OPUS, thinking: "high", label: "Opus · hunter" },
	consolidate: { chain: OPUS, thinking: "medium", label: "Opus · consolidator" },
	ocr: {
		chain: [{ provider: "openai-codex", modelId: process.env.BB_OCR_MODEL ?? "gpt-6.2-sol" }],
		thinking: thinkingFrom("BB_OCR_EFFORT", "high"),
		label: "native OCR review",
	},
	lead: { chain: OPUS, thinking: "medium", label: "Opus · lead" },
	reply: { chain: OPUS, thinking: "medium", label: "Opus · replies" },
	batch: { chain: SOL, thinking: "high", label: "Sol high · OCR batches" },
	check: { chain: SOL, thinking: "high", label: "Sol high · focused checks" },
};

export type Tier = Role;

export async function createBumblebeeModels(config: Config): Promise<MutableModels> {
	const models = createModels({ credentials: new FileCredentialStore(config.paths.credentials) });
	models.setProvider(withNewerCodexModels(openaiCodexProvider()));
	models.setProvider(withNewerCodexModels(openaiProvider()));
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
const NEWER: readonly [id: string, template: string][] = [
	["gpt-6.2-sol", "gpt-6.1-sol"],
	[ASTRA_ID, "gpt-6-astra"],
];
function withNewerCodexModels<P extends ReturnType<typeof openaiCodexProvider> | ReturnType<typeof openaiProvider>>(
	p: P,
): P {
	const known = p.getModels();
	const extra = NEWER.filter(([id]) => !known.some((m) => m.id === id)).flatMap(([id, tmpl]) => {
		const t = known.find((m) => m.id === tmpl);
		return t ? [{ ...t, id, name: id }] : [];
	});
	if (extra.length === 0) return p;
	return {
		...p,
		getModels: () => [...p.getModels(), ...extra],
		getAllModels: () => [...(p.getAllModels?.() ?? p.getModels()), ...extra],
	} as P;
}

/** Providers the operator can log into from the CLI (OAuth/device flows). */
export const LOGIN_PROVIDERS = ["openai-codex"] as const;
