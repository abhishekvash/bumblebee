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
		log: (o) => {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(o)) out[k] = typeof v === "string" ? redactSecrets(v) : v;
			return out;
		},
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
