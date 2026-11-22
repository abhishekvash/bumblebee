/**
 * The low-privilege tool user. Everything that reads untrusted PR content (scanners, OCR, ast-grep, ripgrep, `git
 * ls-files` in agent tools, jev.py) runs as `bbtool` through the setuid helper `bb-runas` (deploy/bb-runas.c) when
 * `BB_TOOL_RUNAS` is set (the container image sets it). bbtool can read mirrors and worktrees and write only to
 * scratch, the osv DB, the jev cache and OCR's home; it can't read /data/auth, the DB, the index/atlas or the App key.
 *
 * Unset (dev, macOS) means tools run as the current user, as before.
 *
 * Permissions: the server runs with umask 027. Shared directories are group `bbtool` (the server user is a member)
 * and setgid, so everything created below them stays in that group: `readable` (2750) for mirrors/worktrees,
 * `writable` (2770) for tool output. bbtool runs with umask 007, so the server can read and remove what it writes.
 */
import { execFile } from "node:child_process";
import { chmodSync, chownSync, existsSync, promises as fs, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { hostProcessEnv, toolUserEnv } from "./config/env.ts";
import { errorMessage, isRecord } from "./core/errors.ts";

const run = promisify(execFile);

function currentUid(): number {
	if (typeof process.getuid !== "function") throw new Error("process.getuid is unavailable on this platform");
	return process.getuid();
}

/** Path of the bb-runas helper, or undefined when tools run as the current user. Read per call (dry runs, tests). */
export const runasHelper = (): string | undefined => toolUserEnv().runas;

/** argv for running `cmd args…` as the tool user (unchanged when no helper is configured). */
export function asTool(cmd: string, args: readonly string[]): [string, string[]] {
	const helper = runasHelper();
	return helper ? [helper, [cmd, ...args]] : [cmd, [...args]];
}

/**
 * A scrubbed environment for a tool. As the tool user: its own HOME, no optional git locks (git as bbtool must not
 * try to rewrite a read-only index), and `safe.directory=*` so git accepts repos owned by the server user.
 */
export function toolEnv(extra: Record<string, string> = {}): Record<string, string> {
	const host = hostProcessEnv();
	const tu = toolUserEnv();
	const env: Record<string, string> = {
		// absolute entries only: an empty or relative PATH entry would resolve a bare tool name from the tool's cwd,
		// which is the PR checkout
		PATH: host.sanitizedPath,
		HOME: host.home,
		LC_ALL: "C",
	};
	if (tu.runas) {
		env.HOME = tu.home;
		env.GIT_OPTIONAL_LOCKS = "0";
	}
	Object.assign(env, extra);
	if (tu.runas) {
		const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
		env[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
		env[`GIT_CONFIG_VALUE_${n}`] = "*";
		env.GIT_CONFIG_COUNT = String(n + 1);
	}
	return env;
}

/**
 * A spawn failure reported by the helper itself (exec of the tool failed, or the privilege change was refused), as a
 * spawn-error string like Node's own (`ENOENT: …`), so callers and the scanner breaker treat it as infrastructure.
 */
export function helperFailure(code: number | null, stderr: string): string | undefined {
	if (!runasHelper() || (code !== 126 && code !== 127)) return undefined;
	const line = stderr.split("\n").find((l) => l.startsWith("bb-runas:"));
	if (!line) return undefined;
	return code === 127 ? `ENOENT: ${line}` : `EACCES: ${line}`;
}

type Shared = "readable" | "writable";

/** Give a directory the shared tool group and mode (no-op without the helper). Must be owned by the server user. */
function share(path: string, kind: Shared): void {
	const mode = kind === "writable" ? 0o2770 : 0o2750;
	const gid = toolUserEnv().gid;
	try {
		chownSync(path, currentUid(), gid);
		chmodSync(path, mode);
	} catch (e: unknown) {
		// created by an earlier run with the right bits (or by bbtool itself inside a writable dir): fine
		const st = statSync(path);
		if (st.gid !== gid || (st.mode & 0o7777 & mode) !== mode) throw e;
	}
}

/**
 * Hand an existing tree the server user created (e.g. an osv DB downloaded before the tool user existed) to the tool
 * group: group bbtool, group-readable (directories also traversable). Entries owned by anyone else are left alone.
 */
function adoptTree(path: string): void {
	const uid = currentUid();
	const gid = toolUserEnv().gid;
	const walk = (p: string) => {
		const st = lstatSync(p);
		if (st.uid !== uid || st.isSymbolicLink()) return;
		if (st.gid !== gid) chownSync(p, uid, gid);
		if (st.isDirectory()) {
			chmodSync(p, (st.mode & 0o7777) | 0o2750);
			for (const e of readdirSync(p)) walk(join(p, e));
		} else chmodSync(p, (st.mode & 0o7777) | 0o040);
	};
	if (existsSync(path)) walk(path);
}

/** mkdir -p, then make the directory readable (not writable) by the tool user (checkout roots). */
export function readableDir(path: string): string {
	mkdirSync(path, { recursive: true });
	if (runasHelper()) share(path, "readable");
	return path;
}

/** mkdir -p, then make the directory writable by the tool user (scratch, tool caches). */
export function toolDir(path: string): string {
	mkdirSync(path, { recursive: true });
	if (runasHelper()) share(path, "writable");
	return path;
}

/**
 * Remove a tree that the tool user may have written into. A tool can create entries the server can't delete (a
 * 0700 temp dir); then the helper removes what it can as bbtool and the server finishes the rest.
 */
export async function removeTree(path: string): Promise<void> {
	try {
		await fs.rm(path, { recursive: true, force: true });
		return;
	} catch (e: unknown) {
		if (!runasHelper()) throw e;
	}
	await run(...asTool("rm", ["-rf", "--", path]), { env: toolEnv(), timeout: 120_000 }).catch(() => undefined);
	await fs.rm(path, { recursive: true, force: true });
}

/**
 * Server startup with a tool user: umask 027, then the data directory layout. /data itself is 0750 group bbtool
 * and NOT setgid, so the DB and anything else created directly in it stay out of the tool group. bbtool must be able
 * to list it: osv-scanner walks the filesystem from `/` down to its target, and a non-listable parent hides the
 * target (names only; every private entry has its own 0700/0600 mode). Private: auth, run, index, atlas (0700) and the DB files (0600). Shared read: mirrors, worktrees.
 * Shared write: osv-db, jev-cache, ocr-home.
 */
export function prepareDataDir(
	dataDir: string,
	paths: { db: string; private: readonly string[]; readable: readonly string[]; writable: readonly string[] },
): void {
	const tu = toolUserEnv();
	if (!tu.runas) return;
	process.umask(0o027);
	mkdirSync(dataDir, { recursive: true });
	chownSync(dataDir, currentUid(), tu.gid);
	chmodSync(dataDir, 0o750);
	for (const p of paths.private) {
		mkdirSync(p, { recursive: true, mode: 0o700 });
		chmodSync(p, 0o700);
	}
	for (const f of [paths.db, `${paths.db}-wal`, `${paths.db}-shm`, `${paths.db}-journal`])
		if (existsSync(f)) chmodSync(f, 0o600);
	for (const p of paths.readable) {
		mkdirSync(p, { recursive: true });
		share(p, "readable");
	}
	for (const p of paths.writable) {
		adoptTree(p);
		toolDir(p);
	}
}

/**
 * Prove the separation before serving: the helper really switches to the tool uid, the tool user can't read any
 * secret path, and it can read checkouts and write its own directories. Throws (the server refuses to start).
 */
export async function selfCheck(c: {
	secret: readonly string[];
	readable: readonly string[];
	writable: readonly string[];
}): Promise<void> {
	const tu = toolUserEnv();
	const helper = tu.runas;
	if (!helper) return;
	const as = (cmd: string, args: string[]) =>
		run(...asTool(cmd, args), { env: toolEnv(), timeout: 30_000 }).then(
			(r) => ({ ok: true, out: r.stdout.trim(), err: "" }),
			(e: unknown) => {
				const stdout = isRecord(e) && typeof e.stdout === "string" ? e.stdout : "";
				const stderr = isRecord(e) && typeof e.stderr === "string" ? e.stderr : "";
				return {
					ok: false,
					out: stdout.trim(),
					err: (stderr || errorMessage(e)).trim(),
				};
			},
		);
	const problems: string[] = [];
	const id = await as("id", ["-u"]);
	const want = String(tu.uid);
	if (!id.ok || id.out !== want)
		problems.push(
			`${helper} does not switch to uid ${want} (got ${id.out || "nothing"}${id.err ? `: ${id.err}` : ""})`,
		);
	if (id.ok && id.out === String(process.getuid?.())) problems.push("tool user is the server user");
	for (const p of c.secret.filter((x) => existsSync(x)))
		if ((await as("test", ["-r", p])).ok) problems.push(`tool user can read ${p}`);
	for (const p of c.readable) if (!(await as("test", ["-r", p])).ok) problems.push(`tool user cannot read ${p}`);
	for (const p of c.writable) if (!(await as("test", ["-w", p])).ok) problems.push(`tool user cannot write ${p}`);
	if (problems.length) throw new Error(`tool user self-check failed:\n- ${problems.join("\n- ")}`);
}
