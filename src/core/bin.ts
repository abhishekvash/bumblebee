/**
 * Executable binary resolution across an optional tools directory and absolute PATH entries.
 * Shared leaf primitive for harnesses, local preflight, and scanners.
 */
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

function isRunnable(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Resolve `name` inside `toolsDir` (if present), else return `name` unchanged for PATH lookup. */
export function binResolver(toolsDir?: string): (name: string) => string {
	// absolute: execFile resolves a relative command against the child's cwd (worktree/scratch), not the server's
	const dir = toolsDir && !isAbsolute(toolsDir) ? resolve(toolsDir) : toolsDir;
	return (name) => {
		if (dir) {
			const p = join(dir, name);
			if (existsSync(p)) return p;
		}
		return name;
	};
}

/** Resolve `name` (explicit path, `toolsDir`, then colon-delimited `searchPath`) to a runnable file path. */
export function findBin(
	name: string,
	toolsDir?: string,
	searchPath = "/usr/local/bin:/usr/bin:/bin",
): string | undefined {
	if (isAbsolute(name) || name.includes("/")) return isRunnable(name) ? name : undefined;
	const fromTools = binResolver(toolsDir)(name);
	if (fromTools !== name && isRunnable(fromTools)) return fromTools;
	for (const dir of searchPath.split(":")) {
		if (!dir) continue;
		const p = join(dir, name);
		if (isRunnable(p)) return p;
	}
	return undefined;
}
