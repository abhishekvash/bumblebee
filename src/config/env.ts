/**
 * Single Zod-validated source of truth for all environment variables.
 * Every other module in `src/` reads from `Config` (or the narrow non-server helpers below) instead of `process.env`.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	ATLAS_AUTO_UPDATE_MODES,
	ATLAS_DEFAULTS,
	type AtlasAutoUpdateMode,
	EMBED_DEFAULTS,
	LOG_LEVELS,
	type LogLevel,
	MODEL_DEFAULTS,
	PIPELINE_DEFAULTS,
	PROVIDER_IDS,
	type ProviderId,
	SERVER_DEFAULTS,
	THINKING_LEVELS,
	VENDOR_MODES,
	type VendorMode,
	TOOL_USER_DEFAULTS,
} from "./constants.ts";

/** Reads `NAME`, or the contents of the file at `NAME_FILE` (Docker secrets). */
function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const file = env[`${name}_FILE`]?.trim();
	if (file) return readFileSync(file, "utf8").trim();
	const raw = env[name]?.trim();
	return raw ? raw : undefined;
}

/** Map empty/whitespace strings to undefined so `z.coerce.number()` never silently coerces `""` into `0`. */
const nonEmpty = <T extends z.ZodTypeAny>(schema: T) =>
	z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), schema);

const optionalString = () =>
	z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().optional());

const strictInt = (opts: { min: number; def: number; zeroOff?: boolean }) =>
	nonEmpty(
		z.coerce
			.number()
			.int()
			.refine((n) => (opts.zeroOff && n === 0) || n >= opts.min, {
				message: opts.zeroOff ? `must be 0 or >= ${opts.min}` : `must be >= ${opts.min}`,
			})
			.default(opts.def),
	);

const optionalStrictInt = (min: number) => nonEmpty(z.coerce.number().int().min(min).optional());

const strictPort = (def: number) => nonEmpty(z.coerce.number().int().min(1).max(65535).default(def));

const optionalStrictBool = (name: string) =>
	z
		.string()
		.optional()
		.transform((v, ctx): boolean | undefined => {
			const s = v?.trim().toLowerCase();
			if (!s) return undefined;
			if (BOOL_OFF.has(s)) return false;
			if (BOOL_ON.has(s)) return true;
			ctx.addIssue({ code: "custom", message: `${name} must be 1/true/yes/on or 0/false/no/off` });
			return z.NEVER;
		});

const AllowedOriginsSchema = z
	.string()
	.optional()
	.transform((v): readonly string[] =>
		(v ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);

const BOOL_ON = new Set(["1", "true", "yes", "on"]);
const BOOL_OFF = new Set(["0", "false", "no", "off"]);

const strictBool = (name: string, def: boolean) =>
	z
		.string()
		.optional()
		.transform((v, ctx) => {
			const s = v?.trim().toLowerCase();
			if (!s) return def;
			if (BOOL_OFF.has(s)) return false;
			if (BOOL_ON.has(s)) return true;
			ctx.addIssue({ code: "custom", message: `${name} must be 1/true/yes/on or 0/false/no/off` });
			return z.NEVER;
		});

const ToolUserEnvSchema = z.object({
	BB_TOOL_RUNAS: optionalString(),
	BB_TOOL_UID: strictInt({ min: 0, def: TOOL_USER_DEFAULTS.uid }),
	BB_TOOL_GID: strictInt({ min: 0, def: TOOL_USER_DEFAULTS.gid }),
	BB_TOOL_HOME: nonEmpty(z.string().default(TOOL_USER_DEFAULTS.home)),
});

const ProviderEnum = z.enum(PROVIDER_IDS);
const ThinkingEnum = z.enum(THINKING_LEVELS);

const DisabledProvidersSchema = z
	.string()
	.optional()
	.transform((v, ctx): readonly ProviderId[] => {
		const raw = (v ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const out: ProviderId[] = [];
		for (const p of raw) {
			const parsed = ProviderEnum.safeParse(p);
			if (!parsed.success) {
				ctx.addIssue({ code: "custom", message: `BB_DISABLE_PROVIDERS contains unknown provider "${p}"` });
				return z.NEVER;
			}
			out.push(parsed.data);
		}
		return out;
	});

const EnvSchema = z.object({
	BB_DATA_DIR: nonEmpty(z.string().default(SERVER_DEFAULTS.dataDir)),
	BB_PORT: strictPort(SERVER_DEFAULTS.port),
	BB_HOST: nonEmpty(z.string().default(SERVER_DEFAULTS.host)),
	BB_LOG_LEVEL: nonEmpty(z.enum(LOG_LEVELS).default(SERVER_DEFAULTS.logLevel)),
	BB_MAX_REVIEWS: strictInt({ min: 1, def: SERVER_DEFAULTS.maxReviews }),
	BB_DEBOUNCE_MS: strictInt({ min: 0, def: SERVER_DEFAULTS.debounceMs }),
	BB_RECONCILE_MS: strictInt({ min: SERVER_DEFAULTS.minReconcileMs, def: SERVER_DEFAULTS.reconcileMs }),
	// the kill switch: a typo must fail startup, not silently leave reviews running
	BB_PAUSED: strictBool("BB_PAUSED", false),
	BB_DEBOUNCE_ALL: strictBool("BB_DEBOUNCE_ALL", false),
	BB_CODEMODE: strictBool("BB_CODEMODE", true),
	BB_DEBUG_REPORT: strictBool("BB_DEBUG_REPORT", false),
	BB_BOT_LOGIN: nonEmpty(
		z
			.string()
			.default(SERVER_DEFAULTS.botLogin)
			.refine((v) => v !== "*", 'BB_BOT_LOGIN cannot be "*"'),
	),
	BB_COMMAND: nonEmpty(z.string().default(SERVER_DEFAULTS.command)),
	BB_CREDENTIALS: optionalString(),
	BB_TOOLS_DIR: optionalString(),
	BB_OCR_HOME: optionalString(),

	// GitHub App + classifier + external keys
	GITHUB_APP_ID: optionalString(),
	GITHUB_PRIVATE_KEY: optionalString(),
	GITHUB_WEBHOOK_SECRET: optionalString(),
	TYPESAFE_API_KEY: optionalString(),
	TYPESAFE_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.typesafeModel)),
	TYPESAFE_BASE_URL: optionalString(),
	OPENAI_API_KEY: optionalString(),
	OPENAI_RESPONSES_API_KEY: optionalString(),
	ANTHROPIC_API_KEY: optionalString(),
	// how each vendor's models are reached (src/config/constants.ts VENDOR_MODES)
	BB_ANTHROPIC_MODE: nonEmpty(z.enum(VENDOR_MODES).default("auto")),
	BB_OPENAI_MODE: nonEmpty(z.enum(VENDOR_MODES).default("auto")),
	// empty string explicitly disables the extra header; only undefined uses the default
	OCR_LLM_EXTRA_HEADERS: z.string().default(PIPELINE_DEFAULTS.ocrExtraHeaders),

	// Models & providers
	BB_OPUS_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.opusModel)),
	BB_SOL_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.solModel)),
	BB_ASTRA_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.astraModel)),
	// unset: follows BB_OPENAI_MODE (`api` → openai, otherwise openai-codex)
	BB_DESIGN_PROVIDER: nonEmpty(ProviderEnum.optional()),
	BB_DESIGN_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.designModel)),
	BB_DESIGN_EFFORT: nonEmpty(ThinkingEnum.default(MODEL_DEFAULTS.designEffort)),
	BB_OCR_MODEL: nonEmpty(z.string().default(MODEL_DEFAULTS.ocrModel)),
	BB_OCR_EFFORT: nonEmpty(ThinkingEnum.default(MODEL_DEFAULTS.ocrEffort)),
	BB_DISABLE_PROVIDERS: DisabledProvidersSchema,

	// Embeddings index
	BB_EMBED_MODEL: nonEmpty(z.string().default(EMBED_DEFAULTS.model)),
	BB_EMBED_DIMS: strictInt({ min: 1, def: EMBED_DEFAULTS.dims }),
	BB_INDEX_MAX_CHUNKS: strictInt({ min: 1, def: EMBED_DEFAULTS.maxChunks }),
	BB_EMBED_CACHE_MAX_BYTES: strictInt({ min: 1, def: EMBED_DEFAULTS.cacheMaxBytes }),

	// Pipeline tunables
	BB_PLAN_CHARS: strictInt({ min: PIPELINE_DEFAULTS.minPlanChars, def: PIPELINE_DEFAULTS.planChars }),
	BB_NUDGE_UNITS: strictInt({ min: 1, def: PIPELINE_DEFAULTS.nudgeUnits, zeroOff: true }),
	BB_MAX_UNITS: strictInt({ min: 1, def: PIPELINE_DEFAULTS.maxUnits, zeroOff: true }),
	BB_HUNT_PARALLEL: strictInt({ min: 1, def: PIPELINE_DEFAULTS.huntParallel }),
	/** Opus conversations at once (hunters, verifier, consolidator) on either route; unset keeps the provider caps. */
	BB_OPUS_SLOTS: optionalStrictInt(1),
	BB_DESIGN_PARALLEL: strictInt({ min: 1, def: PIPELINE_DEFAULTS.designParallel }),
	BB_CHECK_PARALLEL: strictInt({ min: 1, def: PIPELINE_DEFAULTS.checkParallel }),
	BB_OCR_CONCURRENCY: optionalStrictInt(1),
	BB_OCR_TIMEOUT_MIN: optionalStrictInt(0),

	// Atlas + MCP
	BB_ATLAS_ENABLED: strictBool("BB_ATLAS_ENABLED", false),
	BB_MCP_ENABLED: optionalStrictBool("BB_MCP_ENABLED"),
	BB_MCP_HOST: nonEmpty(z.string().default(ATLAS_DEFAULTS.mcpHost)),
	BB_MCP_PORT: strictPort(ATLAS_DEFAULTS.mcpPort),
	BB_MCP_ALLOWED_ORIGINS: AllowedOriginsSchema,
	BB_MCP_ALLOWED_HOSTS: AllowedOriginsSchema,
	BB_MCP_USER_HEADER: optionalString(),
	BB_ATLAS_AUTO_UPDATE: nonEmpty(z.enum(ATLAS_AUTO_UPDATE_MODES).default(ATLAS_DEFAULTS.autoUpdate)),
	BB_ATLAS_DEBOUNCE_MS: strictInt({ min: 0, def: ATLAS_DEFAULTS.debounceMs }),
	BB_ATLAS_STALE_TOUCHES: strictInt({ min: 1, def: ATLAS_DEFAULTS.staleAfterTouches }),
	BB_ATLAS_PROVIDER: nonEmpty(ProviderEnum.optional()),
	BB_ATLAS_MODEL: optionalString(),
	BB_ATLAS_EFFORT: nonEmpty(ThinkingEnum.default(ATLAS_DEFAULTS.effort)),

	// Sentry error reporting (disabled when SENTRY_DSN / SENTRY_DSN_FILE is unset)
	SENTRY_DSN: optionalString(),
	SENTRY_ENVIRONMENT: optionalString(),
	SENTRY_RELEASE: optionalString(),
	SENTRY_ENABLE_LOGS: strictBool("SENTRY_ENABLE_LOGS", false),
	SENTRY_DEBUG: strictBool("SENTRY_DEBUG", false),
});

export type ToolUserConfig = {
	readonly runas?: string;
	readonly uid: number;
	readonly gid: number;
	readonly home: string;
};

export type ModelConfig = {
	readonly anthropicMode: VendorMode;
	readonly openaiMode: VendorMode;
	readonly opusModel: string;
	readonly solModel: string;
	readonly astraModel: string;
	readonly designProvider: ProviderId;
	readonly designModel: string;
	readonly designEffort: (typeof THINKING_LEVELS)[number];
	readonly ocrModel: string;
	readonly ocrEffort: (typeof THINKING_LEVELS)[number];
	readonly atlasProvider?: ProviderId;
	readonly atlasModel?: string;
	readonly atlasEffort: (typeof THINKING_LEVELS)[number];
	readonly disabledProviders: readonly ProviderId[];
	/** Opus conversations at once on whichever route Opus takes (BB_OPUS_SLOTS); unset keeps the provider caps. */
	readonly opusSlots?: number;
	readonly typesafeModel: string;
	readonly typesafeBaseUrl?: string;
};

export type AtlasConfig = {
	readonly enabled: boolean;
	readonly mcpEnabled: boolean;
	readonly mcpHost: string;
	readonly mcpPort: number;
	readonly allowedOrigins: readonly string[];
	readonly allowedHosts: readonly string[];
	readonly userHeader?: string;
	readonly autoUpdate: AtlasAutoUpdateMode;
	readonly debounceMs: number;
	readonly staleTouches: number;
};

export type EmbedConfig = {
	readonly model: string;
	readonly dims: number;
	readonly maxChunks: number;
	readonly cacheMaxBytes: number;
	readonly apiKey?: string;
};

export type PipelineConfig = {
	readonly planChars: number;
	readonly nudgeUnits: number;
	readonly maxUnits: number;
	readonly huntParallel: number;
	readonly designParallel: number;
	readonly checkParallel: number;
	readonly ocrConcurrency: number;
	readonly ocrTimeoutMin?: number;
	readonly ocrHome?: string;
	readonly ocrApiKey?: string;
	readonly ocrExtraHeaders: string;
	readonly codemode: boolean;
	readonly debugReport: boolean;
	readonly debounceAll: boolean;
};

export type SentryConfig = {
	readonly dsn?: string;
	readonly environment: string;
	readonly release?: string;
	readonly enableLogs: boolean;
	readonly debug: boolean;
};

export type Config = {
	readonly BB_DATA_DIR: string;
	readonly BB_PORT: number;
	readonly BB_HOST: string;
	readonly BB_LOG_LEVEL: LogLevel;
	readonly BB_MAX_REVIEWS: number;
	readonly BB_DEBOUNCE_MS: number;
	readonly BB_RECONCILE_MS: number;
	readonly BB_PAUSED: boolean;
	readonly BB_BOT_LOGIN: string;
	readonly BB_COMMAND: string;
	readonly GITHUB_APP_ID?: string;
	readonly GITHUB_PRIVATE_KEY?: string;
	readonly GITHUB_WEBHOOK_SECRET?: string;
	readonly TYPESAFE_API_KEY?: string;
	readonly toolsDir?: string;
	readonly secretFiles: readonly string[];
	readonly models: ModelConfig;
	readonly embed: EmbedConfig;
	readonly pipeline: PipelineConfig;
	readonly atlas: AtlasConfig;
	readonly sentry: SentryConfig;
	readonly paths: {
		readonly db: string;
		readonly mirrors: string;
		readonly worktrees: string;
		readonly auth: string;
		readonly credentials: string;
		readonly index: string;
		readonly atlas: string;
		readonly run: string;
		readonly lockDb: string;
		readonly adminSocket: string;
		readonly loginSocket: string;
		readonly osvDb: string;
		readonly jevCache: string;
	};
};

export function toolUserEnv(env: NodeJS.ProcessEnv = process.env): ToolUserConfig {
	const parsed = ToolUserEnvSchema.parse(env);
	return {
		...(parsed.BB_TOOL_RUNAS ? { runas: parsed.BB_TOOL_RUNAS } : {}),
		uid: parsed.BB_TOOL_UID,
		gid: parsed.BB_TOOL_GID,
		home: parsed.BB_TOOL_HOME,
	};
}

/** A checkout's `.tools/` (pinned scanner binaries for local runs, gitignored), when it exists. Local runs only. */
function repoToolsDir(): string | undefined {
	const dir = fileURLToPath(new URL("../../.tools", import.meta.url));
	return existsSync(dir) ? dir : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = EnvSchema.parse({
		...env,
		GITHUB_PRIVATE_KEY: readSecret(env, "GITHUB_PRIVATE_KEY"),
		GITHUB_WEBHOOK_SECRET: readSecret(env, "GITHUB_WEBHOOK_SECRET"),
		TYPESAFE_API_KEY: readSecret(env, "TYPESAFE_API_KEY"),
		SENTRY_DSN: readSecret(env, "SENTRY_DSN"),
	});
	const d = parsed.BB_DATA_DIR;
	const run = join(d, "run");
	const toolsDir = parsed.BB_TOOLS_DIR;
	// a mode that needs a key fails here, at startup, not halfway through a review
	if (parsed.BB_ANTHROPIC_MODE === "api" && !parsed.ANTHROPIC_API_KEY)
		throw new Error("BB_ANTHROPIC_MODE=api needs ANTHROPIC_API_KEY");
	if (parsed.BB_OPENAI_MODE === "api" && !parsed.OPENAI_API_KEY)
		throw new Error("BB_OPENAI_MODE=api needs OPENAI_API_KEY");
	// OCR on the API (src/review/ocr-review.ts ocrMode): never with `subscription`; with `api`, on
	// OPENAI_RESPONSES_API_KEY or else OPENAI_API_KEY; with `auto`, only when OPENAI_RESPONSES_API_KEY is set
	const ocrApiKey =
		parsed.BB_OPENAI_MODE === "subscription"
			? undefined
			: parsed.BB_OPENAI_MODE === "api"
				? (parsed.OPENAI_RESPONSES_API_KEY ?? parsed.OPENAI_API_KEY)
				: parsed.OPENAI_RESPONSES_API_KEY;
	// on the API, OCR gets a home of Bumblebee's own (unless BB_OCR_HOME names one): its config must declare the
	// `openai-responses` provider (src/review/ocr-review.ts ensureApiProvider), and the user's own OCR config and
	// login are left alone
	const ocrHome = parsed.BB_OCR_HOME ?? (ocrApiKey ? join(d, "ocr-api-home") : undefined);
	const atlasEnabled = parsed.BB_ATLAS_ENABLED;
	const mcpEnabled = atlasEnabled && (parsed.BB_MCP_ENABLED ?? true);
	if (mcpEnabled && parsed.BB_MCP_PORT === parsed.BB_PORT) {
		throw new Error(`BB_MCP_PORT (${parsed.BB_MCP_PORT}) cannot equal BB_PORT (${parsed.BB_PORT})`);
	}
	const secretFiles = [
		env.GITHUB_PRIVATE_KEY_FILE?.trim(),
		env.GITHUB_WEBHOOK_SECRET_FILE?.trim(),
		env.TYPESAFE_API_KEY_FILE?.trim(),
		env.SENTRY_DSN_FILE?.trim(),
	].filter((f): f is string => Boolean(f));
	const sentryEnvironment = parsed.SENTRY_ENVIRONMENT ?? (env.NODE_ENV?.trim() || "development");

	return {
		BB_DATA_DIR: d,
		BB_PORT: parsed.BB_PORT,
		BB_HOST: parsed.BB_HOST,
		BB_LOG_LEVEL: parsed.BB_LOG_LEVEL,
		BB_MAX_REVIEWS: parsed.BB_MAX_REVIEWS,
		BB_DEBOUNCE_MS: parsed.BB_DEBOUNCE_MS,
		BB_RECONCILE_MS: parsed.BB_RECONCILE_MS,
		BB_PAUSED: parsed.BB_PAUSED,
		BB_BOT_LOGIN: parsed.BB_BOT_LOGIN,
		BB_COMMAND: parsed.BB_COMMAND,
		...(parsed.GITHUB_APP_ID ? { GITHUB_APP_ID: parsed.GITHUB_APP_ID } : {}),
		...(parsed.GITHUB_PRIVATE_KEY ? { GITHUB_PRIVATE_KEY: parsed.GITHUB_PRIVATE_KEY } : {}),
		...(parsed.GITHUB_WEBHOOK_SECRET ? { GITHUB_WEBHOOK_SECRET: parsed.GITHUB_WEBHOOK_SECRET } : {}),
		...(parsed.TYPESAFE_API_KEY ? { TYPESAFE_API_KEY: parsed.TYPESAFE_API_KEY } : {}),
		...(toolsDir ? { toolsDir } : {}),
		secretFiles,
		models: {
			anthropicMode: parsed.BB_ANTHROPIC_MODE,
			openaiMode: parsed.BB_OPENAI_MODE,
			opusModel: parsed.BB_OPUS_MODEL,
			solModel: parsed.BB_SOL_MODEL,
			astraModel: parsed.BB_ASTRA_MODEL,
			designProvider: parsed.BB_DESIGN_PROVIDER ?? (parsed.BB_OPENAI_MODE === "api" ? "openai" : "openai-codex"),
			designModel: parsed.BB_DESIGN_MODEL,
			designEffort: parsed.BB_DESIGN_EFFORT,
			ocrModel: parsed.BB_OCR_MODEL,
			ocrEffort: parsed.BB_OCR_EFFORT,
			...(parsed.BB_ATLAS_PROVIDER ? { atlasProvider: parsed.BB_ATLAS_PROVIDER } : {}),
			...(parsed.BB_ATLAS_MODEL ? { atlasModel: parsed.BB_ATLAS_MODEL } : {}),
			atlasEffort: parsed.BB_ATLAS_EFFORT,
			disabledProviders: parsed.BB_DISABLE_PROVIDERS,
			...(parsed.BB_OPUS_SLOTS !== undefined ? { opusSlots: parsed.BB_OPUS_SLOTS } : {}),
			typesafeModel: parsed.TYPESAFE_MODEL,
			...(parsed.TYPESAFE_BASE_URL ? { typesafeBaseUrl: parsed.TYPESAFE_BASE_URL } : {}),
		},
		embed: {
			model: parsed.BB_EMBED_MODEL,
			dims: parsed.BB_EMBED_DIMS,
			maxChunks: parsed.BB_INDEX_MAX_CHUNKS,
			cacheMaxBytes: parsed.BB_EMBED_CACHE_MAX_BYTES,
			...(parsed.OPENAI_API_KEY ? { apiKey: parsed.OPENAI_API_KEY } : {}),
		},
		pipeline: {
			planChars: parsed.BB_PLAN_CHARS,
			nudgeUnits: parsed.BB_NUDGE_UNITS,
			maxUnits: parsed.BB_MAX_UNITS,
			huntParallel: parsed.BB_HUNT_PARALLEL,
			designParallel: parsed.BB_DESIGN_PARALLEL,
			checkParallel: parsed.BB_CHECK_PARALLEL,
			ocrConcurrency:
				parsed.BB_OCR_CONCURRENCY ??
				(ocrApiKey ? PIPELINE_DEFAULTS.ocrConcurrencyApi : PIPELINE_DEFAULTS.ocrConcurrencySubscription),
			...(parsed.BB_OCR_TIMEOUT_MIN !== undefined ? { ocrTimeoutMin: parsed.BB_OCR_TIMEOUT_MIN } : {}),
			...(ocrHome ? { ocrHome } : {}),
			...(ocrApiKey ? { ocrApiKey } : {}),
			ocrExtraHeaders: parsed.OCR_LLM_EXTRA_HEADERS,
			codemode: parsed.BB_CODEMODE,
			debugReport: parsed.BB_DEBUG_REPORT,
			debounceAll: parsed.BB_DEBOUNCE_ALL,
		},
		atlas: {
			enabled: atlasEnabled,
			mcpEnabled,
			mcpHost: parsed.BB_MCP_HOST,
			mcpPort: parsed.BB_MCP_PORT,
			allowedOrigins: parsed.BB_MCP_ALLOWED_ORIGINS,
			allowedHosts: parsed.BB_MCP_ALLOWED_HOSTS.map((h) => h.toLowerCase()),
			...(parsed.BB_MCP_USER_HEADER ? { userHeader: parsed.BB_MCP_USER_HEADER.toLowerCase() } : {}),
			autoUpdate: parsed.BB_ATLAS_AUTO_UPDATE,
			debounceMs: parsed.BB_ATLAS_DEBOUNCE_MS,
			staleTouches: parsed.BB_ATLAS_STALE_TOUCHES,
		},
		sentry: {
			...(parsed.SENTRY_DSN ? { dsn: parsed.SENTRY_DSN } : {}),
			environment: sentryEnvironment,
			...(parsed.SENTRY_RELEASE ? { release: parsed.SENTRY_RELEASE } : {}),
			enableLogs: parsed.SENTRY_ENABLE_LOGS,
			debug: parsed.SENTRY_DEBUG,
		},
		paths: {
			db: join(d, "bumblebee.sqlite"),
			mirrors: join(d, "mirrors"),
			worktrees: join(d, "worktrees"),
			auth: join(d, "auth"),
			// BB_CREDENTIALS points dev tools at an existing pi auth file (used in place, never copied)
			credentials: parsed.BB_CREDENTIALS ?? join(d, "auth", "pi-auth.json"),
			index: join(d, "index"),
			atlas: join(d, "atlas"),
			run,
			lockDb: join(run, "server.lock.db"),
			adminSocket: join(run, "admin.sock"),
			loginSocket: join(run, "login.sock"),
			osvDb: join(d, "osv-db"),
			jevCache: join(d, "jev-cache"),
		},
	};
}

/** Fails fast when the server is started without GitHub App credentials. */
export function requireGitHub(config: Config): { appId: string; privateKey: string; webhookSecret: string } {
	const { GITHUB_APP_ID: appId, GITHUB_PRIVATE_KEY: privateKey, GITHUB_WEBHOOK_SECRET: webhookSecret } = config;
	if (!appId || !privateKey || !webhookSecret) {
		throw new Error("GITHUB_APP_ID, GITHUB_PRIVATE_KEY(_FILE) and GITHUB_WEBHOOK_SECRET(_FILE) are required");
	}
	return { appId, privateKey, webhookSecret };
}

/** Lightweight socket paths for the CLI (must not read server secret files or validate unrelated server settings). */
export function cliPaths(env: NodeJS.ProcessEnv = process.env): { adminSocket: string; loginSocket: string } {
	const dataDir = env.BB_DATA_DIR?.trim() || SERVER_DEFAULTS.dataDir;
	const run = join(dataDir, "run");
	return { adminSocket: join(run, "admin.sock"), loginSocket: join(run, "login.sock") };
}

/** Optional default Atlas HTTP base URL for CLI remote commands (`BB_ATLAS_URL`). */
export function cliAtlasUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env.BB_ATLAS_URL?.trim();
	return raw ? raw : undefined;
}

/** Optional proxy auth headers for Atlas CLI calls behind Cloudflare Access service tokens. */
export function cliAtlasHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const id = env.CF_ACCESS_CLIENT_ID?.trim();
	const secret = env.CF_ACCESS_CLIENT_SECRET?.trim();
	return id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {};
}

/** Import-time logger level; never throws so startup errors still flow through `main.ts`'s catch handler. */
export function initialLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
	const parsed = z.enum(LOG_LEVELS).safeParse(env.BB_LOG_LEVEL?.trim());
	return parsed.success ? parsed.data : SERVER_DEFAULTS.logLevel;
}

/** Log to stderr instead of stdout: set by commands that print a report on stdout (`bumblebee review`). */
export function logToStderr(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.BB_LOG_STDERR === "1";
}

/**
 * For a command that prints a report on stdout: logs go to stderr, at `warn` unless BB_LOG_LEVEL says otherwise.
 * Must run before anything imports `src/log.ts` (see `src/cli-preamble.ts`).
 */
export function routeLogsToStderr(env: NodeJS.ProcessEnv = process.env): void {
	env.BB_LOG_STDERR = "1";
	if (!env.BB_LOG_LEVEL?.trim()) env.BB_LOG_LEVEL = "warn";
}

/**
 * Where the local CLI keeps its state (logins, the OSV database, mirrors, caches): BB_DATA_DIR, else
 * `$XDG_DATA_HOME/bumblebee`, else `~/.local/share/bumblebee`. Never the server's `/data`.
 */
export function localDataDir(env: NodeJS.ProcessEnv = process.env): string {
	const own = env.BB_DATA_DIR?.trim();
	if (own) return own;
	const xdg = env.XDG_DATA_HOME?.trim();
	return join(xdg || join(env.HOME?.trim() || homedir(), ".local", "share"), "bumblebee");
}

/** The config for a local run: the environment, with the local data dir and no review debounce. */
export function loadLocalConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const tools = env.BB_TOOLS_DIR?.trim() || repoToolsDir();
	return loadConfig({
		...env,
		BB_DATA_DIR: localDataDir(env),
		BB_DEBOUNCE_MS: "0",
		...(tools ? { BB_TOOLS_DIR: tools } : {}),
	});
}

/**
 * Import-time Sentry configuration for `src/instrument.ts`. Never throws (an unreadable `SENTRY_DSN_FILE` or invalid
 * bool is surfaced cleanly by `loadConfig()` inside `main.ts`'s startup error handler).
 */
export function initialSentryConfig(env: NodeJS.ProcessEnv = process.env): SentryConfig {
	let dsn: string | undefined;
	try {
		dsn = readSecret(env, "SENTRY_DSN");
	} catch {
		dsn = undefined;
	}
	const environment = env.SENTRY_ENVIRONMENT?.trim() || env.NODE_ENV?.trim() || "development";
	const release = env.SENTRY_RELEASE?.trim() || undefined;
	const enableLogsRaw = env.SENTRY_ENABLE_LOGS?.trim().toLowerCase();
	const debugRaw = env.SENTRY_DEBUG?.trim().toLowerCase();
	return {
		...(dsn ? { dsn } : {}),
		environment,
		...(release ? { release } : {}),
		enableLogs: enableLogsRaw ? BOOL_ON.has(enableLogsRaw) : false,
		debug: debugRaw ? BOOL_ON.has(debugRaw) : false,
	};
}

/** Host PATH/HOME for scrubbed child processes (intentionally kept out of `Config` so test configs don't blank PATH). */
export function hostProcessEnv(env: NodeJS.ProcessEnv = process.env): {
	readonly path: string;
	readonly sanitizedPath: string;
	readonly home: string;
} {
	const rawPath = env.PATH ?? "";
	const sanitizedPath = rawPath
		.split(":")
		.filter((d) => d.startsWith("/"))
		.join(":");
	return {
		path: rawPath || "/usr/bin:/bin",
		sanitizedPath: sanitizedPath || "/usr/local/bin:/usr/bin:/bin",
		home: env.HOME ?? "/tmp",
	};
}
