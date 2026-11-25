/**
 * Scanner selection + execution. Each applicable scanner runs once, retried once on `tool_failed`.
 * A circuit breaker per scanner stops hammering a broken tool/upstream: after N consecutive infra failures it
 * short-circuits to `infra_unavailable` (still fail-closed, but fast) until the cool-down expires. The breaker is
 * process-wide, so only shared-infrastructure failures count (the tool can't start, the DB/upstream is unavailable);
 * a `tool_failed` caused by one repo's input or base config must not block every other repo.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SCANNER_DEFAULTS, SERVER_DEFAULTS } from "../config/constants.ts";
import type { Config } from "../config/env.ts";
import { errorMessage } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { captureDegraded, clearDegraded } from "../sentry.ts";
import { removeTree, toolDir } from "../tooluser.ts";
import { ADVISORY_SCANNERS, OPT_IN_SCANNERS } from "./advisory.ts";
import { betterleaks } from "./betterleaks.ts";
import { opengrepScanner } from "./opengrep.ts";
import { osvScanner } from "./osv.ts";
import type { ScanContext, Scanner, ScanResult } from "./types.ts";

export type ScannerSettings = {
	readonly toolsDir?: string;
	readonly osvDbDir: string;
	readonly osvMaxDbAgeMs: number;
	readonly opengrepRules: readonly string[];
	/** Per-repo `scanners:` toggles from base config. Security scanners can't be disabled per repo. */
	readonly enabled?: Readonly<Record<string, boolean>>;
	readonly extra?: readonly Scanner[];
};

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** The scanners every review runs (server and local CLI), from the config. */
export function scannerSettingsFor(config: Config): ScannerSettings {
	return {
		...(config.toolsDir ? { toolsDir: config.toolsDir } : {}),
		osvDbDir: config.paths.osvDb,
		osvMaxDbAgeMs: SERVER_DEFAULTS.osvMaxDbAgeMs,
		opengrepRules: [join(REPO_ROOT, "rules/opengrep/bumblebee-blocking.yml")],
		extra: ADVISORY_SCANNERS,
	};
}

/** Whether the offline OSV database is there and fresh (`refresh-osv` writes `current/.bb-refreshed`). */
export function osvDbStatus(dbDir: string): { ready: boolean; ageHours: number | null; stale: boolean } {
	try {
		const mtimeMs = statSync(join(dbDir, "current", ".bb-refreshed")).mtimeMs;
		const ageMs = Math.max(0, Date.now() - mtimeMs);
		return {
			ready: true,
			ageHours: Math.round((ageMs / 3600_000) * 10) / 10,
			stale: ageMs > SERVER_DEFAULTS.osvMaxDbAgeMs,
		};
	} catch {
		return { ready: false, ageHours: null, stale: true };
	}
}

export function binResolver(toolsDir?: string): (name: string) => string {
	// absolute: execFile resolves a relative command against the scanner's cwd (worktree/scratch), not the server's
	const dir = toolsDir && !isAbsolute(toolsDir) ? resolve(toolsDir) : toolsDir;
	return (name) => {
		if (dir) {
			const p = join(dir, name);
			if (existsSync(p)) return p;
		}
		return name;
	};
}

/** ast-grep: tools dir → the bundled node_modules binary → PATH. */
export function astGrepBin(toolsDir?: string): string {
	const root = fileURLToPath(new URL("../..", import.meta.url));
	const candidates = [
		toolsDir ? join(resolve(toolsDir), "ast-grep") : "",
		join(root, "node_modules/.bin/ast-grep"),
	].filter(Boolean);
	return candidates.find((c) => existsSync(c)) ?? "ast-grep";
}

export function scannersFor(settings: ScannerSettings): Scanner[] {
	const all: Scanner[] = [
		betterleaks,
		osvScanner({ dbDir: settings.osvDbDir, maxDbAgeMs: settings.osvMaxDbAgeMs }),
		opengrepScanner(settings.opengrepRules),
		...(settings.extra ?? []),
	];
	return all.filter((s) => {
		if (s.security) return true;
		if (OPT_IN_SCANNERS.has(s.name)) return settings.enabled?.[s.name] === true;
		return settings.enabled?.[s.name] !== false;
	});
}

/** Failures of shared infrastructure (count toward the process-wide breaker), as opposed to repo-specific input. */
const SPAWN_ERROR = /^E[A-Z]+:/;
const isInfraFailure = (r: ScanResult) =>
	r.completion === "infra_unavailable" || (r.completion === "tool_failed" && SPAWN_ERROR.test(r.detail ?? ""));

const breaker = new Map<string, { failures: number; openUntil: number }>();

export async function runScanners(
	scanners: readonly Scanner[],
	ctx: Omit<ScanContext, "scratch">,
	scratchRoot: string,
): Promise<ScanResult[]> {
	const applicable = scanners.filter((s) => s.applies({ ...ctx, scratch: scratchRoot }));
	return Promise.all(
		applicable.map(async (s) => {
			const scratch = join(scratchRoot, s.name);
			toolDir(scratch);
			const b = breaker.get(s.name);
			if (b && b.openUntil > Date.now()) {
				return {
					scanner: s.name,
					completion: "infra_unavailable",
					security: s.security,
					findings: [],
					durationMs: 0,
					detail: `circuit open after ${b.failures} consecutive failures; retry after ${new Date(b.openUntil).toISOString()}`,
				} satisfies ScanResult;
			}
			const failed = (e: unknown): ScanResult => ({
				scanner: s.name,
				completion: "tool_failed",
				security: s.security,
				findings: [],
				durationMs: 0,
				detail: errorMessage(e),
			});
			let r: ScanResult;
			try {
				r = await s.run({ ...ctx, scratch }).catch(failed);
				// no retry once the review is superseded/cancelled
				if (r.completion === "tool_failed" && !ctx.signal?.aborted) r = await s.run({ ...ctx, scratch }).catch(() => r);
			} finally {
				// scratch holds exported source and reports: drop it once this scanner (and its retry) is done
				await removeTree(scratch).catch(() => undefined);
			}
			if (r.completion === "ok") {
				breaker.delete(s.name);
				clearDegraded(`scanner.circuit.${s.name}`);
			} else if (isInfraFailure(r)) {
				const cur = breaker.get(s.name) ?? { failures: 0, openUntil: 0 };
				cur.failures++;
				if (cur.failures >= SCANNER_DEFAULTS.breakerThreshold) {
					cur.openUntil = Date.now() + SCANNER_DEFAULTS.breakerCooldownMs;
					captureDegraded(
						`scanner.circuit.${s.name}`,
						`scanner ${s.name} circuit opened after ${cur.failures} consecutive infrastructure failures`,
						{
							component: "scanners.registry",
							level: s.security ? "error" : "warning",
							tags: { scanner: s.name, security: s.security },
							extra: {
								failures: cur.failures,
								openUntil: new Date(cur.openUntil).toISOString(),
								detail: redactSecrets(r.detail ?? "").slice(0, 300),
							},
						},
					);
				}
				breaker.set(s.name, cur);
			}
			// details are checkpointed and published (summary, Check Run): never carry a credential from tool output
			return r.detail === undefined ? r : { ...r, detail: redactSecrets(r.detail) };
		}),
	);
}
