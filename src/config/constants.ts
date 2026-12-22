/**
 * Central compile-time defaults, timeouts, limits, and static domain identifiers.
 * Environment overrides live exclusively in `src/config/env.ts`.
 */

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * In-process pi-durable model providers, subscription-only: Claude Code CLI via vendored `pi-claude-code`, and
 * ChatGPT/Codex via pi-ai's `openai-codex` (OAuth login only, no API-key route).
 */
export const PROVIDER_IDS = ["claude-code", "openai-codex"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const SERVER_DEFAULTS = {
	dataDir: "/data",
	port: 3000,
	host: "0.0.0.0",
	logLevel: "info" as LogLevel,
	maxReviews: 4,
	debounceMs: 60_000,
	reconcileMs: 15 * 60_000,
	minReconcileMs: 60_000,
	botLogin: "bumblebee[bot]",
	command: "@bumblebee",
	shutdownDrainMs: 10_000,
	keepAliveTimeoutMs: 100_000,
	headersTimeoutMs: 101_000,
	worktreeMaxAgeMs: 7 * 24 * 3600_000,
	inboxTtlMs: 7 * 24 * 3600_000,
	osvRefreshAfterMs: 12 * 3600_000,
	osvMaxDbAgeMs: 48 * 3600_000,
} as const;

export const ADMIN_DEFAULTS = {
	/** Largest NDJSON line either side accepts; anything bigger is a protocol error and closes the connection. */
	maxFrameBytes: 1 << 20,
	maxInFlight: 4,
	idleMs: 5 * 60_000,
	callTimeoutMs: 120_000,
	reconcileCallTimeoutMs: 600_000,
	osvRefreshCallTimeoutMs: 1_900_000,
} as const;

export const MODEL_DEFAULTS = {
	opusModel: "claude-opus-5-6",
	codexModel: "gpt-6.3-astra",
	agyModel: "gemini-4-neon",
	defaultEffort: "high" as ThinkingLevel,
	/** Default concurrency caps per subscription quota pool. */
	poolCaps: {
		claude: 6,
		openai: 4,
		antigravity: 8,
	} as Record<string, number>,
} as const;

export const PIPELINE_DEFAULTS = {
	planChars: 100_000,
	minPlanChars: 20_000,
	nudgeUnits: 3,
	maxUnits: 8,
	huntParallel: 6,
	/** Files per Stage 1 reviewer conversation: more and it runs out of turns before reporting. */
	huntBatchFiles: 12,
	designParallel: 3,
	checkParallel: 3,
	/** How many times one review may stop for an unavailable model and come back (src/durable/unavailable.ts). */
	modelRetries: 6,
} as const;

export const EMBED_DEFAULTS = {
	model: "gemini-embedding-2",
	dims: 768,
	decisionModel: "gemini-decision-2",
	geminiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
	/** Soft daily ceiling on Gemini API requests (embeddings + decisions) to prevent runaway spend. */
	geminiDailyCalls: 5000,
	/** Bumped whenever chunking or embedding prompt format changes, forcing snapshot rebuilds. */
	chunkerVersion: 2,
	promptVersion: 2,
	maxChunks: 100_000,
	cacheMaxBytes: 2 * 1024 ** 3,
	chunkLines: 45,
	chunkBytes: 1800,
	requestBytes: 250_000,
	requestInputs: 64,
	requestTimeoutMs: 60_000,
} as const;

export const TOOL_USER_DEFAULTS = {
	uid: 10002,
	gid: 10002,
	home: "/home/bbtool",
} as const;

export const SCANNER_DEFAULTS = {
	breakerThreshold: 3,
	breakerCooldownMs: 10 * 60_000,
} as const;

/** A writer adds this label to force a full AI review of a PR above the size ceiling; it lasts while the label stays. */
export const FORCE_LABEL = "bumblebee:force-review";

export const ATLAS_AUTO_UPDATE_MODES = ["off", "seeded", "all"] as const;
export type AtlasAutoUpdateMode = (typeof ATLAS_AUTO_UPDATE_MODES)[number];

export const ATLAS_DEFAULTS = {
	mcpHost: "127.0.0.1",
	mcpPort: 8008,
	autoUpdate: "seeded" as AtlasAutoUpdateMode,
	debounceMs: 60_000,
	staleAfterTouches: 3,
	maxPendingPrs: 30,
	maxSourcePrsPerFeature: 20,
	refreshCooldownMs: 5 * 60_000,
	effort: "high" as ThinkingLevel,
	mcpBodyMaxBytes: 1 << 20,
	bundleBodyMaxBytes: 10 << 20,
	maxReviewDeferrals: 5,
} as const;

export const SENTRY_DEFAULTS = {
	flushTimeoutMs: 5_000,
	degradedCooldownMs: 15 * 60_000,
	reconcileAlertThreshold: 3,
	maxBreadcrumbs: 30,
} as const;
