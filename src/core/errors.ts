/**
 * Safe inspection, typed operational errors, and redacted serialization for caught `unknown` values.
 * Replaces unchecked `(e as Error)` / `.catch((e: Error) => …)` casts.
 */
import { redactSecrets } from "./redact.ts";

export function errorMessage(e: unknown): string {
	if (e instanceof Error) return e.message;
	if (typeof e === "string") return e;
	if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") return e.message;
	return String(e);
}

/** HTTP status code attached by Octokit / fetch-style errors or AppError, if numeric. */
export function httpStatus(e: unknown): number | undefined {
	if (typeof e === "object" && e !== null && "status" in e && typeof e.status === "number") return e.status;
	return undefined;
}

/** POSIX/Node error code (e.g. `"ENOENT"`), or numeric exit code when present. */
export function errorCode(e: unknown): string | number | undefined {
	if (typeof e !== "object" || e === null || !("code" in e)) return undefined;
	return typeof e.code === "string" || typeof e.code === "number" ? e.code : undefined;
}

/** Narrow unknown record helper for runtime checks without `as`. */
export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Structured operational/domain error. Uses `appCode` (never `code`) so it cannot collide with
 * POSIX/Node errno checks (`errorCode(e) === "ENOENT"`).
 */
export class AppError extends Error {
	readonly appCode: string;
	readonly status: number;
	readonly retryable: boolean;
	readonly reportToSentry: boolean;
	readonly details?: Readonly<Record<string, unknown>>;

	constructor(
		message: string,
		opts: {
			appCode: string;
			status: number;
			retryable?: boolean;
			reportToSentry?: boolean;
			details?: Readonly<Record<string, unknown>>;
			cause?: unknown;
		},
	) {
		super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
		this.name = "AppError";
		this.appCode = opts.appCode;
		this.status = opts.status;
		this.retryable = opts.retryable ?? false;
		this.reportToSentry = opts.reportToSentry ?? opts.status >= 500;
		if (opts.details !== undefined) this.details = opts.details;
	}
}

export class ValidationError extends AppError {
	constructor(message: string, details?: Readonly<Record<string, unknown>>) {
		super(message, {
			appCode: "validation_error",
			status: 400,
			reportToSentry: false,
			...(details !== undefined ? { details } : {}),
		});
		this.name = "ValidationError";
	}
}

export class ForbiddenError extends AppError {
	constructor(message: string, details?: Readonly<Record<string, unknown>>) {
		super(message, {
			appCode: "forbidden",
			status: 403,
			reportToSentry: false,
			...(details !== undefined ? { details } : {}),
		});
		this.name = "ForbiddenError";
	}
}

export class NotFoundError extends AppError {
	constructor(message: string, details?: Readonly<Record<string, unknown>>) {
		super(message, {
			appCode: "not_found",
			status: 404,
			reportToSentry: false,
			...(details !== undefined ? { details } : {}),
		});
		this.name = "NotFoundError";
	}
}

export class ConflictError extends AppError {
	constructor(message: string, details?: Readonly<Record<string, unknown>>) {
		super(message, {
			appCode: "conflict",
			status: 409,
			reportToSentry: false,
			...(details !== undefined ? { details } : {}),
		});
		this.name = "ConflictError";
	}
}

/** Preserve an Error instance (and its stack) or wrap a non-Error throw. */
export function toError(e: unknown): Error {
	return e instanceof Error ? e : new Error(errorMessage(e));
}

/** True when `e` represents an AbortSignal / AbortController cancellation. */
export function isAbortError(e: unknown): boolean {
	if (typeof e !== "object" || e === null) return false;
	const name = "name" in e && typeof e.name === "string" ? e.name : "";
	if (name === "AbortError") return true;
	return errorCode(e) === "ABORT_ERR";
}

/** True for expected operational/domain failures that should not alert Sentry as unexpected bugs. */
export function isExpectedError(e: unknown): boolean {
	if (isAbortError(e)) return true;
	return e instanceof AppError && !e.reportToSentry;
}

const TRANSIENT_CODES = new Set<string | number>([
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EPIPE",
	"EAI_AGAIN",
	"ENOTFOUND",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);

/** True when `e` looks like a transient upstream HTTP 5xx/429 or network transport error. */
export function isTransientNetworkError(e: unknown): boolean {
	const status = httpStatus(e);
	if (status !== undefined && (status === 429 || status >= 500)) return true;
	const code = errorCode(e);
	if (code !== undefined && TRANSIENT_CODES.has(code)) return true;
	if (e instanceof Error && e.cause !== undefined && e.cause !== e) {
		const causeCode = errorCode(e.cause);
		if (causeCode !== undefined && TRANSIENT_CODES.has(causeCode)) return true;
	}
	const name = e instanceof Error ? e.name : "";
	if (name === "TimeoutError") return true;
	return false;
}

/**
 * Redacted, safe structured representation of an error for Pino logs (preserves stack, codes, and bounded `cause`
 * chain without ever reading raw `stdout`, `stderr`, `cmd`, `request`, or `response` properties).
 */
export function serializeError(e: unknown, depth = 0): Record<string, unknown> {
	if (e instanceof Error) {
		const out: Record<string, unknown> = {
			name: e.name,
			message: redactSecrets(e.message),
		};
		if (e.stack) out.stack = redactSecrets(e.stack);
		const code = errorCode(e);
		if (code !== undefined) out.code = code;
		if (e instanceof AppError) out.appCode = e.appCode;
		const status = httpStatus(e);
		if (status !== undefined) out.status = status;
		if (e.cause !== undefined && e.cause !== e && depth < 3) {
			out.cause = serializeError(e.cause, depth + 1);
		}
		return out;
	}
	return { message: redactSecrets(errorMessage(e)) };
}
