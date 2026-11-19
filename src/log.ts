import pino from "pino";

/** Secret-bearing keys are redacted from every log line. */
export const log = pino({
	level: process.env.BB_LOG_LEVEL ?? "info",
	redact: {
		paths: ["*.token", "*.apiKey", "*.access", "*.refresh", "*.privateKey", "*.authorization", "headers.authorization"],
		censor: "[redacted]",
	},
	base: { svc: "bumblebee" },
});

export type Log = typeof log;
