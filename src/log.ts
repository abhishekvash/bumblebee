import pino from "pino";
import { redactSecrets } from "./review/redact.ts";

/**
 * Secret-bearing keys are redacted from every log line, and credential-shaped text inside string fields (e.g. an
 * `execFile` error message that repeats git's `Authorization:` argument) is redacted too.
 */
export const log = pino({
	level: process.env.BB_LOG_LEVEL ?? "info",
	redact: {
		paths: ["*.token", "*.apiKey", "*.access", "*.refresh", "*.privateKey", "*.authorization", "headers.authorization"],
		censor: "[redacted]",
	},
	formatters: {
		log: (o) => deepRedact(o) as Record<string, unknown>,
	},
	hooks: {
		logMethod(args, method) {
			const a = args as unknown[];
			for (let i = 0; i < a.length; i++) if (typeof a[i] === "string") a[i] = redactSecrets(a[i] as string);
			return method.apply(this, a as Parameters<typeof method>);
		},
	},
	base: { svc: "bumblebee" },
});

export type Log = typeof log;

/** Redact credential-shaped text in every string, including ones nested in arrays and objects (bounded depth). */
function deepRedact(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return redactSecrets(v);
	if (depth > 6 || v === null || typeof v !== "object") return v;
	if (v instanceof Error)
		return { name: v.name, message: redactSecrets(v.message), stack: redactSecrets(v.stack ?? "") };
	if (Array.isArray(v)) return v.map((x) => deepRedact(x, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(v)) out[k] = deepRedact(x, depth + 1);
	return out;
}
