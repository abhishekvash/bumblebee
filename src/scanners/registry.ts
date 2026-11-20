/**
 * Scanner selection + execution. Each applicable scanner runs once, retried once on `tool_failed`.
 * A circuit breaker per scanner stops hammering a broken tool/upstream: after N consecutive infra failures it
 * short-circuits to `infra_unavailable` (still fail-closed, but fast) until the cool-down expires.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { OPT_IN_SCANNERS } from "./advisory.ts";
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

export function binResolver(toolsDir?: string): (name: string) => string {
	return (name) => {
		if (toolsDir) {
			const p = join(toolsDir, name);
			if (existsSync(p)) return p;
		}
		return name;
	};
}

export function scannersFor(settings: ScannerSettings): Scanner[] {
	const all: Scanner[] = [
		betterleaks,
		osvScanner({ dbDir: settings.osvDbDir, maxDbAgeMs: settings.osvMaxDbAgeMs }),
		opengrepScanner(settings.opengrepRules),
		...(settings.extra ?? []),
	];
	return all.filter((s) =>
		s.security
			? true
			: OPT_IN_SCANNERS.has(s.name)
				? settings.enabled?.[s.name] === true
				: settings.enabled?.[s.name] !== false,
	);
}

const breaker = new Map<string, { failures: number; openUntil: number }>();
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 10 * 60_000;

export async function runScanners(
	scanners: readonly Scanner[],
	ctx: Omit<ScanContext, "scratch">,
	scratchRoot: string,
): Promise<ScanResult[]> {
	const applicable = scanners.filter((s) => s.applies({ ...ctx, scratch: scratchRoot }));
	return Promise.all(
		applicable.map(async (s) => {
			const scratch = join(scratchRoot, s.name);
			mkdirSync(scratch, { recursive: true });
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
			let r = await s.run({ ...ctx, scratch }).catch(
				(e: unknown) =>
					({
						scanner: s.name,
						completion: "tool_failed",
						security: s.security,
						findings: [],
						durationMs: 0,
						detail: (e as Error).message,
					}) satisfies ScanResult,
			);
			if (r.completion === "tool_failed") r = await s.run({ ...ctx, scratch }).catch(() => r);
			if (r.completion === "ok") breaker.delete(s.name);
			else {
				const cur = breaker.get(s.name) ?? { failures: 0, openUntil: 0 };
				cur.failures++;
				if (cur.failures >= BREAKER_THRESHOLD) cur.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
				breaker.set(s.name, cur);
			}
			return r;
		}),
	);
}
