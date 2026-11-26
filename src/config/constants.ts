/**
 * Central compile-time defaults, timeouts, limits, and static domain identifiers.
 * Environment overrides live exclusively in `src/config/env.ts`.
 */

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const PROVIDER_IDS = ["claude-code", "anthropic", "openai-codex", "openai", "typesafe"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * How a vendor's models are reached (BB_ANTHROPIC_MODE, BB_OPENAI_MODE):
 *   auto:         the subscription login first, the API key as a fallback (when set);
 *   subscription: the login only, never the paid API;
 *   api:          the API key only.
 */
export const VENDOR_MODES = ["auto", "subscription", "api"] as const;
export type VendorMode = (typeof VENDOR_MODES)[number];

/** Providers the operator can log into from the CLI (OAuth/device flows). */
export const LOGIN_PROVIDERS = ["openai-codex"] as const;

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
	loginDeadlineMs: 15 * 60_000,
} as const;

export const MODEL_DEFAULTS = {
	opusModel: "claude-opus-5-5",
	solModel: "gpt-6.1-sol",
	astraModel: "gpt-6.2-astra",
	designProvider: "openai-codex" as ProviderId,
	designModel: "gpt-6.2-sol",
	designEffort: "high" as ThinkingLevel,
	ocrModel: "gpt-6.2-sol",
	ocrEffort: "high" as ThinkingLevel,
	typesafeModel: "jev-latest",
	dailyApiBudgetUsd: 20,
	providerCaps: {
		"openai-codex": 4,
		"claude-code": 2,
		openai: 4,
		anthropic: 4,
		typesafe: 8,
	} satisfies Record<ProviderId, number>,
} as const;

export const PIPELINE_DEFAULTS = {
	planChars: 100_000,
	minPlanChars: 20_000,
	nudgeUnits: 3,
	maxUnits: 8,
	huntParallel: 4,
	/** Files per hunter conversation: more and it runs out of turns before it reports (a 41-file unit did). */
	huntBatchFiles: 12,
	designParallel: 3,
	checkParallel: 2,
	ocrConcurrencySubscription: 4,
	ocrConcurrencyApi: 2,
	ocrBaseTimeoutMin: 30,
	ocrPerUnitTimeoutMin: 3,
	ocrMaxTimeoutMin: 180,
	/** How many times one review may stop for an unavailable model and come back (src/durable/unavailable.ts). */
	modelRetries: 6,
	/** OCR reports a usage limit without a reset time: retry after this long. */
	ocrQuotaWaitMs: 30 * 60_000,
	ocrExtraHeaders: "session-id={ocr_session_key}",
} as const;

export const EMBED_DEFAULTS = {
	model: "text-embedding-3-large",
	dims: 1024,
	maxChunks: 100_000,
	cacheMaxBytes: 2 * 1024 ** 3,
	chunkLines: 120,
	chunkBytes: 6000,
	requestBytes: 250_000,
	requestInputs: 96,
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
	effort: "medium" as ThinkingLevel,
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
