/**
 * Safe inspection of caught `unknown` values. Replaces unchecked `(e as Error)` / `.catch((e: Error) => …)` casts.
 */

export function errorMessage(e: unknown): string {
	if (e instanceof Error) return e.message;
	if (typeof e === "string") return e;
	if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") return e.message;
	return String(e);
}

/** HTTP status code attached by Octokit / fetch-style errors, if numeric. */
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
