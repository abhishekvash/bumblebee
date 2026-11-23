/**
 * Redact credential-shaped strings from any text Bumblebee publishes or logs (comments, summaries, Check Run text,
 * learnings commits, error details). Scanners redact their own reports, but model output, quotes and tool stderr can
 * repeat a secret from the diff or the environment. Patterns are high-confidence shapes only, to keep code readable.
 */
const PATTERNS: readonly RegExp[] = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
	/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
	/\b(?:sk|rk)-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g, // OpenAI / Anthropic style keys
	/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
	/\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
	/\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
	/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
	/(\bAuthorization:\s*(?:Basic|Bearer|token)\s+)[A-Za-z0-9+/=._~-]{8,}/gi,
	/(\bx-access-token:)[^@\s"']+/gi,
	/\bnpm_[A-Za-z0-9]{36}\b/g, // npm access tokens
	/(\b[a-z][a-z0-9+.-]*:\/\/)[^@\s/?#]+(@)/gi, // any userinfo in URLs (user:pass@ or a bare token@)
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const re of PATTERNS)
		out = out.replace(re, (m, prefix?: string, suffix?: string) =>
			typeof prefix === "string" && m.startsWith(prefix)
				? `${prefix}[REDACTED]${typeof suffix === "string" ? suffix : ""}`
				: "[REDACTED]",
		);
	return out;
}

/** Key names whose values may carry opaque tokens/secrets that match no regex pattern (excludes plural `tokens`). */
export const SECRET_KEY_RE =
	/(?:token$|secret|passw|api[_-]?key|private[_-]?key|authorization|cookie|dsn|x-hub-signature|cf-access)|^(?:access|refresh)$/i;

export function isSecretKey(key: string): boolean {
	return SECRET_KEY_RE.test(key);
}

/** Deeply redact secret-bearing keys and credential-shaped text across a plain record (bounded depth). */
export function deepRedactRecord(o: Record<string, unknown>, depth = 0): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(o)) {
		out[k] = isSecretKey(k) ? "[redacted]" : deepRedact(x, depth + 1);
	}
	return out;
}

/** Redact secret-bearing keys and credential-shaped text in strings, Errors, arrays, and objects (bounded depth). */
export function deepRedact(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return redactSecrets(v);
	if (depth > 6 || v === null || typeof v !== "object") return v;
	if (v instanceof Error) {
		const rec: Record<string, unknown> = {
			name: v.name,
			message: redactSecrets(v.message),
			stack: redactSecrets(v.stack ?? ""),
		};
		const code = "code" in v ? v.code : undefined;
		if (typeof code === "string" || typeof code === "number") rec.code = code;
		const appCode = "appCode" in v ? v.appCode : undefined;
		if (typeof appCode === "string") rec.appCode = appCode;
		const status = "status" in v ? v.status : undefined;
		if (typeof status === "number") rec.status = status;
		if (v.cause !== undefined && depth < 5) rec.cause = deepRedact(v.cause, depth + 1);
		return rec;
	}
	if (Array.isArray(v)) return v.map((x) => deepRedact(x, depth + 1));
	return deepRedactRecord(v as Record<string, unknown>, depth);
}
