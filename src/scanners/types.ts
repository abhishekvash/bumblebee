import { execFile } from "node:child_process";
import type { Finding } from "../review/finding.ts";

/** Completion record: the gate fails closed unless every *security* scanner that applied completed `ok`. */
export type Completion = "ok" | "tool_failed" | "infra_unavailable" | "skipped";

export type ScanResult = {
	readonly scanner: string;
	readonly completion: Completion;
	readonly security: boolean;
	readonly findings: Finding[];
	readonly durationMs: number;
	readonly detail?: string;
};

export type ScanContext = {
	readonly mirror: string;
	readonly worktree: string;
	readonly headSha: string;
	readonly baseSha: string;
	readonly mergeBase: string;
	readonly changedPaths: readonly string[];
	/** Scanner config files read from BASE (never from the PR head). */
	readonly baseFiles: Readonly<Record<string, string>>;
	readonly scratch: string;
	readonly signal?: AbortSignal;
	readonly bin: (name: string) => string;
};

export interface Scanner {
	readonly name: string;
	/** Security scanners fail closed; advisory ones only add notes. */
	readonly security: boolean;
	applies(ctx: ScanContext): boolean;
	run(ctx: ScanContext): Promise<ScanResult>;
}

export type Exec = { code: number | null; stdout: string; stderr: string; spawnError?: string };

/** Run a tool with argv (no shell), a scrubbed env, a timeout, and no throw on non-zero exit. */
export function exec(
	cmd: string,
	args: readonly string[],
	opts: { cwd: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<Exec> {
	return new Promise((resolve) => {
		execFile(
			cmd,
			args as string[],
			{
				cwd: opts.cwd,
				timeout: opts.timeoutMs ?? 300_000,
				maxBuffer: 256 << 20,
				signal: opts.signal,
				env: {
					PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
					HOME: opts.env?.HOME ?? process.env.HOME ?? "/tmp",
					LC_ALL: "C",
					...opts.env,
				},
			},
			(error, stdout, stderr) => {
				const e = error as (NodeJS.ErrnoException & { code?: number | string }) | null;
				if (e && typeof e.code === "string")
					return resolve({ code: null, stdout, stderr, spawnError: `${e.code}: ${e.message}` });
				resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout, stderr });
			},
		);
	});
}

export const tail = (s: string, n = 600) => (s.length > n ? `…${s.slice(-n)}` : s);
