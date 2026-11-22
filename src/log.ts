import pino from "pino";
import { initialLogLevel } from "./config/env.ts";
import { redactSecrets } from "./core/redact.ts";

/**
 * Secret-bearing keys are redacted from every log line, and credential-shaped text inside string fields (e.g. an
 * `execFile` error message that repeats git's `Authorization:` argument) is redacted too.
 */
export const log = pino({
	level: initialLogLevel(),
	redact: {
		paths: ["*.token", "*.apiKey", "*.access", "*.refresh", "*.privateKey", "*.authorization", "headers.authorization"],
		censor: "[redacted]",
	},
	formatters: {
		log: (o) => deepRedactRecord(o),
	},
	hooks: {
		logMethod(args, method) {
			const redacted = args.map((item) => (typeof item === "string" ? redactSecrets(item) : item));
			return method.apply(this, redacted as Parameters<typeof method>);
		},
	},
	base: { svc: "bumblebee" },
});

export type Log = typeof log;

function deepRedactRecord(o: Record<string, unknown>, depth = 0): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, x] of Object.entries(o)) out[k] = deepRedact(x, depth + 1);
	return out;
}

/** Redact credential-shaped text in every string, including ones nested in arrays and objects (bounded depth). */
function deepRedact(v: unknown, depth = 0): unknown {
	if (typeof v === "string") return redactSecrets(v);
	if (depth > 6 || v === null || typeof v !== "object") return v;
	if (v instanceof Error)
		return { name: v.name, message: redactSecrets(v.message), stack: redactSecrets(v.stack ?? "") };
	if (Array.isArray(v)) return v.map((x) => deepRedact(x, depth + 1));
	return deepRedactRecord(v as Record<string, unknown>, depth);
}
