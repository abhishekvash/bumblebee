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
