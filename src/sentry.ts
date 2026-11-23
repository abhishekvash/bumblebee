/**
 * Single Sentry facade for Bumblebee. No other module imports `@sentry/node` directly.
 *
 * Security & noise posture:
 *   - Disabled (all helpers are no-ops) when neither `SENTRY_DSN` nor `SENTRY_DSN_FILE` is set.
 *   - Must NOT import `src/log.ts` (so `src/instrument.ts` initializes Sentry before `pino` loads).
 *   - Strict `dataCollection` lockdown (no userInfo, cookies, bodies, query params, AI/MCP payloads, or stack
 *     frame locals) and `httpIntegration({ maxRequestBodySize: "none" })`.
 *   - Default `OnUncaughtException` and `OnUnhandledRejection` integrations are excluded so Node's startup crash
 *     semantics stay intact and `src/server.ts` owns process-level fatal handling without double-reporting.
 *   - `beforeSend`, `beforeBreadcrumb`, and `beforeSendLog` scrub all strings and secret keys via `deepRedact` and
 *     strip request bodies/cookies/query strings/non-allowlisted headers.
 */
import * as Sentry from "@sentry/node";
import { SENTRY_DEFAULTS } from "./config/constants.ts";
import type { SentryConfig } from "./config/env.ts";
import { errorCode, httpStatus, isAbortError, isExpectedError, isRecord, toError } from "./core/errors.ts";
import { deepRedact, deepRedactRecord, redactSecrets } from "./core/redact.ts";

export type SentryTags = Readonly<Record<string, string | number | boolean | undefined>>;

export type SentryErrorContext = {
	readonly component: string;
	readonly level?: Sentry.SeverityLevel;
	readonly tags?: SentryTags;
	readonly extra?: Readonly<Record<string, unknown>>;
	readonly fingerprint?: readonly string[];
	/** Capture even if `isExpectedError(err)` is true. */
	readonly force?: boolean;
};

export type SentryDegradedContext = {
	readonly component: string;
	readonly level?: "warning" | "error";
	readonly tags?: SentryTags;
	readonly extra?: Readonly<Record<string, unknown>>;
	readonly cooldownMs?: number;
};

export type SentryStatus = {
	readonly enabled: boolean;
	readonly environment: string;
	readonly release: string | null;
};

const EXCLUDED_DEFAULT_INTEGRATIONS = new Set([
	"OnUncaughtException",
	"OnUnhandledRejection",
	"LocalVariables",
	"Http",
	"Hono",
]);

const ALLOWED_REQUEST_HEADERS = new Set([
	"user-agent",
	"x-github-event",
	"x-github-delivery",
	"content-type",
	"mcp-protocol-version",
]);

let initialized = false;
let enabled = false;
let activeEnvironment = "development";
let activeRelease: string | null = null;
const degradedLastSent = new Map<string, number>();

function isRetryLaterError(err: unknown): boolean {
	return err instanceof Error && (err.name === "RetryLater" || err.name === "ProviderCooling");
}

function scrubHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const kept: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		if (ALLOWED_REQUEST_HEADERS.has(k.toLowerCase())) {
			kept[k] = redactSecrets(v);
		}
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

function scrubEvent(event: Sentry.ErrorEvent, hint: Sentry.EventHint): Sentry.ErrorEvent | null {
	const orig = hint.originalException;
	if (orig !== undefined && (isAbortError(orig) || isRetryLaterError(orig))) return null;

	if (typeof event.message === "string") {
		event.message = redactSecrets(event.message);
	}
	if (event.exception?.values) {
		for (const ex of event.exception.values) {
			if (typeof ex.value === "string") ex.value = redactSecrets(ex.value);
			if (ex.stacktrace?.frames) {
				for (const frame of ex.stacktrace.frames) {
					delete frame.vars;
				}
			}
		}
	}
	if (event.request) {
		delete event.request.data;
		delete event.request.cookies;
		delete event.request.query_string;
		const cleanHeaders = scrubHeaders(event.request.headers);
		if (cleanHeaders) event.request.headers = cleanHeaders;
		else delete event.request.headers;
		if (typeof event.request.url === "string") {
			event.request.url = redactSecrets(event.request.url.split("?")[0] ?? event.request.url);
		}
	}
	if (event.breadcrumbs) {
		for (const b of event.breadcrumbs) {
			if (typeof b.message === "string") b.message = redactSecrets(b.message);
			if (b.data && isRecord(b.data)) b.data = deepRedactRecord(b.data);
		}
	}
	if (event.tags && isRecord(event.tags)) {
		const nextTags: Record<string, string | number | boolean> = {};
		for (const [k, v] of Object.entries(event.tags)) {
			if (typeof v === "string") nextTags[k] = redactSecrets(v);
			else if (typeof v === "number" || typeof v === "boolean") nextTags[k] = v;
		}
		event.tags = nextTags;
	}
	if (event.extra && isRecord(event.extra)) {
		event.extra = deepRedactRecord(event.extra);
	}
	if (event.contexts && isRecord(event.contexts)) {
		const nextContexts: Record<string, Record<string, unknown> | undefined> = {};
		for (const [k, v] of Object.entries(event.contexts)) {
			nextContexts[k] = isRecord(v) ? deepRedactRecord(v) : undefined;
		}
		event.contexts = nextContexts;
	}
	return event;
}

function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null {
	if (typeof breadcrumb.message === "string") {
		breadcrumb.message = redactSecrets(breadcrumb.message);
	}
	if (breadcrumb.data && isRecord(breadcrumb.data)) {
		breadcrumb.data = deepRedactRecord(breadcrumb.data);
	}
	return breadcrumb;
}

function scrubLog(logItem: Sentry.Log): Sentry.Log | null {
	if (typeof logItem.message === "string") {
		logItem.message = redactSecrets(logItem.message);
	}
	if (logItem.attributes && isRecord(logItem.attributes)) {
		logItem.attributes = deepRedactRecord(logItem.attributes);
	}
	return logItem;
}

/**
 * Initialize Sentry once. Safe no-op when `cfg.dsn` is unset. Returns `true` if Sentry is active.
 */
export function initSentry(cfg: SentryConfig): boolean {
	if (initialized) return enabled;
	activeEnvironment = cfg.environment;
	activeRelease = cfg.release ?? null;
	if (!cfg.dsn) {
		initialized = true;
		enabled = false;
		return false;
	}
	initialized = true;
	enabled = true;
	Sentry.init({
		dsn: cfg.dsn,
		environment: cfg.environment,
		...(cfg.release ? { release: cfg.release } : {}),
		includeLocalVariables: false,
		enableOpenTelemetrySetup: false,
		debug: cfg.debug,
		maxBreadcrumbs: SENTRY_DEFAULTS.maxBreadcrumbs,
		dataCollection: {
			userInfo: false,
			cookies: false,
			httpHeaders: {
				request: { allow: [...ALLOWED_REQUEST_HEADERS] },
				response: false,
			},
			httpBodies: [],
			urlQueryParams: false,
			graphQL: { document: false, variables: false },
			genAI: { inputs: false, outputs: false },
			mcp: { inputs: false, outputs: false },
			databaseQueryData: false,
			queues: false,
			stackFrameVariables: false,
		},
		integrations: (defaults) => [
			...defaults.filter((i) => !EXCLUDED_DEFAULT_INTEGRATIONS.has(i.name)),
			Sentry.httpIntegration({ maxRequestBodySize: "none", breadcrumbs: true, spans: false }),
			...(cfg.enableLogs
				? [
						Sentry.pinoIntegration({
							error: { levels: [] },
							log: { levels: ["warn", "error", "fatal"] },
						}),
					]
				: []),
		],
		beforeSend: scrubEvent,
		beforeBreadcrumb: scrubBreadcrumb,
		beforeSendLog: cfg.enableLogs ? scrubLog : () => null,
	});
	return true;
}

export function sentryStatus(): SentryStatus {
	return { enabled, environment: activeEnvironment, release: activeRelease };
}

export function isSentryEnabled(): boolean {
	return enabled;
}

/** Record a redacted breadcrumb (called by Pino logger hook). No-op when Sentry is disabled. */
export function addSentryBreadcrumb(breadcrumb: {
	readonly category: string;
	readonly level: Sentry.SeverityLevel;
	readonly message: string;
	readonly data?: Record<string, unknown>;
}): void {
	if (!enabled) return;
	Sentry.addBreadcrumb({
		category: breadcrumb.category,
		level: breadcrumb.level,
		message: redactSecrets(breadcrumb.message),
		...(breadcrumb.data ? { data: deepRedactRecord(breadcrumb.data) } : {}),
	});
}

/** Isolate durable background task breadcrumbs/tags from concurrent tasks and HTTP requests. */
export function withTaskScope<T>(fn: () => Promise<T>): Promise<T> {
	if (!enabled) return fn();
	return Sentry.withIsolationScope(() => fn());
}

/**
 * Capture an unexpected error with structured Bumblebee context. Returns the Sentry event ID if sent.
 * Skips aborts, `RetryLater`, and expected operational errors (unless `ctx.force` is set).
 */
export function captureError(err: unknown, ctx: SentryErrorContext): string | undefined {
	if (!enabled) return undefined;
	if (isAbortError(err) || isRetryLaterError(err)) return undefined;
	if (!ctx.force && isExpectedError(err)) return undefined;

	const error = toError(err);
	let eventId: string | undefined;
	Sentry.withScope((scope) => {
		scope.setTag("component", ctx.component);
		const code = errorCode(err);
		if (code !== undefined) scope.setTag("errorCode", String(code));
		const status = httpStatus(err);
		if (status !== undefined) scope.setTag("httpStatus", String(status));
		if (ctx.tags) {
			for (const [k, v] of Object.entries(ctx.tags)) {
				if (v !== undefined) scope.setTag(k, redactSecrets(String(v)));
			}
		}
		if (ctx.level) scope.setLevel(ctx.level);
		if (ctx.fingerprint && ctx.fingerprint.length > 0) scope.setFingerprint([...ctx.fingerprint]);
		if (ctx.extra) {
			for (const [k, v] of Object.entries(ctx.extra)) {
				scope.setExtra(k, deepRedact(v));
			}
		}
		eventId = Sentry.captureException(error);
	});
	return eventId;
}

/**
 * Report a degraded infrastructure condition (auth/billing stop, scanner breaker open, OSV refresh failure,
 * repeated reconcile failure) with per-key cooldown so loops never flood Sentry.
 */
export function captureDegraded(key: string, message: string, ctx: SentryDegradedContext): void {
	if (!enabled) return;
	const now = Date.now();
	const cooldown = ctx.cooldownMs ?? SENTRY_DEFAULTS.degradedCooldownMs;
	const prev = degradedLastSent.get(key);
	if (prev !== undefined && now - prev < cooldown) return;
	degradedLastSent.set(key, now);

	Sentry.withScope((scope) => {
		scope.setTag("component", ctx.component);
		scope.setTag("degradedKey", key);
		if (ctx.tags) {
			for (const [k, v] of Object.entries(ctx.tags)) {
				if (v !== undefined) scope.setTag(k, redactSecrets(String(v)));
			}
		}
		scope.setLevel(ctx.level ?? "warning");
		scope.setFingerprint(["degraded", key]);
		if (ctx.extra) {
			for (const [k, v] of Object.entries(ctx.extra)) {
				scope.setExtra(k, deepRedact(v));
			}
		}
		Sentry.captureMessage(redactSecrets(message), ctx.level ?? "warning");
	});
}

/** Clear cooldown state for a degraded key once the subsystem recovers so the next outage alerts immediately. */
export function clearDegraded(key: string): void {
	degradedLastSent.delete(key);
}

/** Flush pending Sentry events within a bounded timeout. Never throws. */
export async function flushSentry(timeoutMs: number = SENTRY_DEFAULTS.flushTimeoutMs): Promise<void> {
	if (!enabled) return;
	try {
		await Sentry.flush(timeoutMs);
	} catch {
		/* never fail shutdown on telemetry flush */
	}
}

/** Flush and close the Sentry client within a bounded timeout. Never throws. */
export async function closeSentry(timeoutMs: number = SENTRY_DEFAULTS.flushTimeoutMs): Promise<void> {
	if (!enabled) return;
	try {
		await Sentry.close(timeoutMs);
	} catch {
		/* never fail shutdown on telemetry close */
	}
}
