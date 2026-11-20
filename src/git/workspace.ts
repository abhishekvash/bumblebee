/**
 * Git plumbing: one bare mirror per repo, one worktree per (PR, generation). All git calls use argv (no shell),
 * `--no-pager`, no external diff/textconv, and an askpass-free credential header so tokens never land in
 * remotes, URLs, or the worktree config.
 */
import { execFile } from "node:child_process";
import { existsSync, promises as fs, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_BUFFER = 256 << 20;

export async function git(
	cwd: string,
	args: readonly string[],
	opts: { token?: string; input?: string } = {},
): Promise<string> {
	const auth = opts.token
		? ["-c", `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString("base64")}`]
		: [];
	const { stdout } = await run("git", [...auth, "-c", "core.quotepath=off", "--no-pager", ...args], {
		cwd,
		maxBuffer: MAX_BUFFER,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: process.env.HOME ?? "/tmp",
			GIT_TERMINAL_PROMPT: "0",
			GIT_CONFIG_NOSYSTEM: "1",
			LC_ALL: "C",
		},
	});
	return stdout;
}

export type Checkout = {
	readonly mirror: string;
	readonly worktree: string;
	readonly headSha: string;
	readonly baseSha: string;
	readonly mergeBase: string;
};

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

export class Workspace {
	readonly #mirrors: string;
	readonly #worktrees: string;
	constructor(mirrors: string, worktrees: string) {
		this.#mirrors = mirrors;
		this.#worktrees = worktrees;
		mkdirSync(mirrors, { recursive: true });
		mkdirSync(worktrees, { recursive: true });
	}

	mirrorPath(fullName: string): string {
		return join(this.#mirrors, `${safe(fullName)}.git`);
	}

	/** Create or refresh the bare mirror; fetch the PR head and base refs. Idempotent. */
	async fetch(fullName: string, cloneUrl: string, token: string | undefined, refs: readonly string[]): Promise<string> {
		const mirror = this.mirrorPath(fullName);
		if (!existsSync(join(mirror, "HEAD"))) {
			mkdirSync(mirror, { recursive: true });
			await git(mirror, ["init", "--bare", "-q"]);
			await git(mirror, ["config", "remote.origin.url", cloneUrl]);
			await git(mirror, ["config", "gc.auto", "0"]);
		}
		await git(mirror, ["fetch", "-q", "--no-tags", "--prune", "origin", ...refs], { token });
		return mirror;
	}

	/** Worktree at `headSha`, keyed by name (e.g. `<pr>-<generation>`). Re-running returns the existing one. */
	async checkout(fullName: string, name: string, headSha: string, baseSha: string): Promise<Checkout> {
		const mirror = this.mirrorPath(fullName);
		const worktree = join(this.#worktrees, safe(`${fullName}-${name}`));
		if (!existsSync(join(worktree, ".git"))) {
			await git(mirror, ["worktree", "prune"]);
			await git(mirror, ["worktree", "add", "-q", "--detach", "--force", worktree, headSha]);
		}
		// replies only need the head; skip merge-base when no base is given
		const mergeBase = baseSha ? (await git(mirror, ["merge-base", baseSha, headSha])).trim() : "";
		return { mirror, worktree, headSha, baseSha, mergeBase };
	}

	async remove(checkout: Pick<Checkout, "mirror" | "worktree">): Promise<void> {
		await git(checkout.mirror, ["worktree", "remove", "--force", checkout.worktree]).catch(() => undefined);
		await fs.rm(checkout.worktree, { recursive: true, force: true });
	}

	/** Remove worktrees older than `maxAgeMs` (nightly prune). */
	async prune(maxAgeMs: number, now = Date.now()): Promise<string[]> {
		const removed: string[] = [];
		for (const entry of await fs.readdir(this.#worktrees)) {
			const p = join(this.#worktrees, entry);
			const st = await fs.stat(p).catch(() => undefined);
			if (st && now - st.mtimeMs > maxAgeMs) {
				await fs.rm(p, { recursive: true, force: true });
				removed.push(entry);
			}
		}
		for (const entry of await fs.readdir(this.#mirrors))
			await git(join(this.#mirrors, entry), ["worktree", "prune"]).catch(() => undefined);
		return removed;
	}
}

/** Unified diff for the PR (merge-base..head), rename detection on, plain patches. */
export function prDiff(
	mirror: string,
	mergeBase: string,
	head: string,
	paths: readonly string[] = [],
): Promise<string> {
	return git(mirror, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"-M",
		"--unified=3",
		`${mergeBase}..${head}`,
		...(paths.length ? ["--", ...paths] : []),
	]);
}

/** Read a file at a commit; undefined when absent. Used to load base-branch config. */
export async function showFile(mirror: string, sha: string, path: string): Promise<string | undefined> {
	try {
		return await git(mirror, ["show", `${sha}:${path}`]);
	} catch {
		return undefined;
	}
}

/** List paths under a directory at a commit. */
export async function listTree(mirror: string, sha: string, dir: string): Promise<string[]> {
	try {
		const out = await git(mirror, ["ls-tree", "-r", "--name-only", sha, "--", dir]);
		return out.split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

export async function isAncestor(mirror: string, ancestor: string, descendant: string): Promise<boolean> {
	try {
		await git(mirror, ["merge-base", "--is-ancestor", ancestor, descendant]);
		return true;
	} catch {
		return false;
	}
}
