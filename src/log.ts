import pino from "pino";
import { initialLogLevel, logToStderr } from "./config/env.ts";
import { isRecord, serializeError } from "./core/errors.ts";
import { deepRedactRecord, redactSecrets } from "./core/redact.ts";
import { addSentryBreadcrumb, isSentryEnabled } from "./sentry.ts";

function pinoLevelToSentry(level: number): "debug" | "info" | "warning" | "error" | "fatal" {
	if (level >= 60) return "fatal";
	if (level >= 50) return "error";
	if (level >= 40) return "warning";
	if (level >= 30) return "info";
	return "debug";
}

/**
 * Secret-bearing keys are redacted from every log line, and credential-shaped text inside string fields (e.g. an
 * `execFile` error message that repeats git's `Authorization:` argument) is redacted too.
 */
const options: pino.LoggerOptions = {
	level: initialLogLevel(),
	redact: {
		paths: ["*.token", "*.apiKey", "*.access", "*.refresh", "*.privateKey", "*.authorization", "headers.authorization"],
		censor: "[redacted]",
	},
	formatters: {
		log: (o) => deepRedactRecord(o),
	},
	hooks: {
		logMethod(args, method, level) {
			const redacted = args.map((item) => (typeof item === "string" ? redactSecrets(item) : item));
			if (level >= 30 && isSentryEnabled()) {
				const first = redacted[0];
				const second = redacted[1];
				const message =
					typeof first === "string"
						? first
						: typeof second === "string"
							? second
							: isRecord(first) && typeof first.msg === "string"
								? redactSecrets(first.msg)
								: "";
				const data =
					first instanceof Error ? serializeError(first) : isRecord(first) ? deepRedactRecord(first) : undefined;
				if (message || data) {
					addSentryBreadcrumb({
						category: "pino",
						level: pinoLevelToSentry(level),
						message,
						...(data ? { data } : {}),
					});
				}
			}
			return method.apply(this, redacted as Parameters<typeof method>);
		},
	},
	base: { svc: "bumblebee" },
};

/** Where stderr log lines go: stderr itself, unless a live status line needs to step aside (`setLogWriter`). */
let writeLog = (line: string): void => {
	process.stderr.write(line);
};

/** Route stderr log lines through `w` and return a disposer that restores the previous writer. */
export function setLogWriter(w: (line: string) => void): () => void {
	const prev = writeLog;
	writeLog = w;
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		if (writeLog === w) writeLog = prev;
	};
}

/** Commands that print a report on stdout (`bumblebee review`) set BB_LOG_STDERR=1 before anything imports this. */
export const log = logToStderr() ? pino(options, { write: (line: string) => writeLog(line) }) : pino(options);

export type Log = typeof log;
