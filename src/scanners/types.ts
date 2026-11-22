import { execFile } from "node:child_process";
import type { Finding } from "../core/finding.ts";
import { asTool, helperFailure, toolEnv } from "../tooluser.ts";

/** Completion record: the gate fails closed unless every *security* scanner that applied completed `ok`. */
export type Completion = "ok" | "tool_failed" | "infra_unavailable" | "skipped";

export type ScanResult = {
	readonly scanner: string;
	readonly completion: Completion;
	readonly security: boolean;
	readonly findings: Finding[];
	readonly durationMs: number;
	readonly detail?: string;
	/** File-scoped scanners: the paths actually analysed. Only these can have open findings marked fixed. */
	readonly covered?: readonly string[];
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

/**
 * Run a tool with argv (no shell), a scrubbed env, a timeout, and no throw on non-zero exit. With a tool user
 * configured (BB_TOOL_RUNAS) it runs as that user via the bb-runas helper; see src/tooluser.ts.
 */
export function exec(
	cmd: string,
	args: readonly string[],
	opts: { cwd: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<Exec> {
	const [file, argv] = asTool(cmd, args);
	return new Promise((resolve) => {
		execFile(
			file,
			argv,
			{
				cwd: opts.cwd,
				timeout: opts.timeoutMs ?? 300_000,
				// bounded per child (scanners run in parallel, two children each): over-budget output fails the run
				maxBuffer: 64 << 20,
				...(opts.signal ? { signal: opts.signal } : {}),
				env: toolEnv(opts.env),
			},
			(error, stdout, stderr) => {
				const e = error as
					| (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null })
					| null;
				if (!e) return resolve({ code: 0, stdout, stderr });
				if (typeof e.code === "string")
					return resolve({ code: null, stdout, stderr, spawnError: `${e.code}: ${e.message}` });
				// timeout / abort / signal: the run did not finish, so its output is not a result (never a synthetic exit 1)
				if (e.killed || e.signal || typeof e.code !== "number")
					return resolve({ code: null, stdout, stderr, spawnError: `killed (${e.signal ?? "no exit code"})` });
				// the helper could not start the tool: a spawn error, like Node's own ENOENT
				const helper = helperFailure(e.code, stderr);
				if (helper) return resolve({ code: null, stdout, stderr, spawnError: helper });
				resolve({ code: e.code, stdout, stderr });
			},
		);
	});
}

export const tail = (s: string, n = 600) => (s.length > n ? `…${s.slice(-n)}` : s);
