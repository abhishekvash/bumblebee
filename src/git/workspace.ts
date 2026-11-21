/**
 * Git plumbing: one bare mirror per repo, one worktree per (PR, generation). All git calls use argv (no shell),
 * `--no-pager`, no external diff/textconv, and an askpass-free credential header so tokens never land in
 * remotes, URLs, or the worktree config.
 */
import { execFile } from "node:child_process";
import { existsSync, promises as fs, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { redactSecrets } from "../review/redact.ts";
import { removeTree } from "../tooluser.ts";

const run = promisify(execFile);
const MAX_BUFFER = 256 << 20;
const TIMEOUT_MS = 15 * 60_000;

/**
 * Run git. The auth header travels in the child's environment (GIT_CONFIG_*), never argv, scoped to `url` when given.
 * Global and system config are ignored, so a service account's `diff.noprefix` or `url.*.insteadOf` can't change
 * output or redirect the header. Errors are redacted, since Node puts argv and stderr into the message.
 */
export async function git(
	cwd: string,
	args: readonly string[],
	opts: { token?: string; url?: string; signal?: AbortSignal } = {},
): Promise<string> {
	const auth: Record<string, string> = opts.token
		? {
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: opts.url ? `http.${opts.url}.extraHeader` : "http.extraHeader",
				GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString("base64")}`,
			}
		: {};
	try {
		const { stdout } = await run(
			"git",
			["-c", "core.quotepath=off", "-c", "core.symlinks=false", "--no-pager", ...args],
			{
				cwd,
				maxBuffer: MAX_BUFFER,
				timeout: TIMEOUT_MS,
				...(opts.signal ? { signal: opts.signal } : {}),
				env: {
					// absolute entries only (git runs with a checkout or mirror as cwd)
					PATH:
						(process.env.PATH ?? "")
							.split(":")
							.filter((d) => d.startsWith("/"))
							.join(":") || "/usr/bin:/bin",
					HOME: process.env.HOME ?? "/tmp",
					GIT_TERMINAL_PROMPT: "0",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					LC_ALL: "C",
					...auth,
				},
			},
		);
		return stdout;
	} catch (e) {
		const err = e as Error & { code?: unknown; stderr?: string };
		const safe = new Error(redactSecrets(err.message ?? String(e)));
		Object.assign(safe, { code: err.code, stderr: redactSecrets(String(err.stderr ?? "")) });
		throw safe;
	}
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
	readonly #locks = new Map<string, Promise<unknown>>();
	constructor(mirrors: string, worktrees: string) {
		// absolute: `worktree add` resolves relative paths against the mirror (git's cwd), fs calls against ours
		this.#mirrors = resolve(mirrors);
		this.#worktrees = resolve(worktrees);
		mkdirSync(this.#mirrors, { recursive: true });
		mkdirSync(this.#worktrees, { recursive: true });
	}

	/** Where `checkout(fullName, name, …)` puts its worktree (deterministic, so cleanup can find it before it's saved). */
	worktreePath(fullName: string, name: string): string {
		return join(this.#worktrees, safe(`${fullName}-${name}`));
	}

	mirrorPath(fullName: string): string {
		return join(this.#mirrors, `${safe(fullName)}.git`);
	}

	/** Create or refresh the bare mirror; fetch the PR head and base refs. Idempotent; serialized per mirror. */
	async fetch(fullName: string, cloneUrl: string, token: string | undefined, refs: readonly string[]): Promise<string> {
		const mirror = this.mirrorPath(fullName);
		const prev = this.#locks.get(mirror) ?? Promise.resolve();
		const next = prev.catch(() => undefined).then(() => this.#fetch(mirror, cloneUrl, token, refs));
		const tail = next.catch(() => undefined);
		this.#locks.set(mirror, tail);
		void tail.then(() => {
			if (this.#locks.get(mirror) === tail) this.#locks.delete(mirror);
		});
		return next;
	}

	async #fetch(mirror: string, cloneUrl: string, token: string | undefined, refs: readonly string[]): Promise<string> {
		mkdirSync(mirror, { recursive: true });
		// all (re)applied every time (init is idempotent): repairs a mirror interrupted mid-setup, follows renames
		await git(mirror, ["init", "--bare", "-q"]);
		await git(mirror, ["config", "remote.origin.url", cloneUrl]);
		await git(mirror, ["config", "gc.auto", "0"]);
		await retireConflictingRefs(mirror, refs);
		// fetch the current URL directly (not the stored remote) with the header scoped to it
		await git(mirror, ["fetch", "-q", "--no-tags", "--prune", cloneUrl, ...refs], { token, url: cloneUrl });
		return mirror;
	}

	/** Worktree at `headSha`, keyed by name (e.g. `<pr>-<generation>`). Re-running returns the existing one. */
	async checkout(fullName: string, name: string, headSha: string, baseSha: string): Promise<Checkout> {
		const mirror = this.mirrorPath(fullName);
		const worktree = this.worktreePath(fullName, name);
		// reuse only a complete checkout of exactly `headSha`; a tree left half-built by a crash is rebuilt
		const reusable =
			existsSync(join(worktree, ".git")) &&
			(await git(worktree, ["rev-parse", "HEAD"]).catch(() => "")).trim() === headSha &&
			(await git(worktree, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "x")) === "";
		if (!reusable) {
			await this.remove({ mirror, worktree });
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
		// per-checkout scratch (scanner reports, exported base files) lives beside it; see review/pipeline scratchFor
		await removeTree(`${checkout.worktree}.scratch`);
	}

	/** Remove worktrees older than `maxAgeMs` (nightly prune). */
	async prune(maxAgeMs: number, now = Date.now()): Promise<string[]> {
		const removed: string[] = [];
		for (const entry of await fs.readdir(this.#worktrees)) {
			const p = join(this.#worktrees, entry);
			const st = await fs.stat(p).catch(() => undefined);
			if (st && now - st.mtimeMs > maxAgeMs) {
				// scratch and design dirs beside worktrees hold tool-user output
				await removeTree(p);
				removed.push(entry);
			}
		}
		for (const entry of await fs.readdir(this.#mirrors))
			await git(join(this.#mirrors, entry), ["worktree", "prune"]).catch(() => undefined);
		return removed;
	}
}

/**
 * `--prune` only covers the refspecs being fetched, so a branch replaced by one under the same prefix
 * (`refs/bb/base/foo` → `refs/bb/base/foo/bar`, or the reverse) would collide forever. Delete local refs that
 * conflict with a destination before fetching.
 */
async function retireConflictingRefs(mirror: string, refs: readonly string[]): Promise<void> {
	const dsts = refs.map((r) => r.split(":")[1]).filter((d): d is string => !!d);
	if (dsts.length === 0) return;
	const have = (await git(mirror, ["for-each-ref", "--format=%(refname)", "refs/bb/"])).split("\n").filter(Boolean);
	for (const ref of have)
		if (dsts.some((d) => ref.startsWith(`${d}/`) || d.startsWith(`${ref}/`)))
			await git(mirror, ["update-ref", "-d", ref]);
}

/** Unified diff for the PR (merge-base..head), rename detection on, plain patches. */
export function prDiff(
	mirror: string,
	mergeBase: string,
	head: string,
	paths: readonly string[] = [],
	/** Paths to leave out (e.g. huge generated or lock files no reviewer reads). */
	exclude: readonly string[] = [],
): Promise<string> {
	return git(mirror, [
		"diff",
		"--no-ext-diff",
		"--no-textconv",
		"--no-color",
		"-M",
		"--unified=3",
		"--src-prefix=a/",
		"--dst-prefix=b/",
		`${mergeBase}..${head}`,
		...(paths.length || exclude.length
			? ["--", ...paths.map(literal), ...exclude.map((p) => `:(exclude,literal)${p}`)]
			: []),
	]);
}

/** Exact-path pathspec: PR filenames may contain glob characters or a leading `:`. */
const literal = (p: string) => `:(literal)${p}`;

/**
 * Read a file at a commit; undefined only when the path is verifiably absent (or not a file). Other git failures
 * (bad object, size, I/O) throw, so base config can't silently fall back to defaults.
 */
export async function showFile(mirror: string, sha: string, path: string): Promise<string | undefined> {
	const entry = await git(mirror, ["ls-tree", "-z", sha, "--", literal(path)]);
	const meta = entry.split("\0").find(Boolean)?.split("\t")[0]?.split(" ");
	if (meta?.[1] !== "blob" || !meta[2]) return undefined;
	return git(mirror, ["cat-file", "blob", meta[2]]);
}

/** List file paths under a directory at a commit (NUL-delimited, so odd names survive). Git failures throw. */
export async function listTree(mirror: string, sha: string, dir: string): Promise<string[]> {
	const out = await git(mirror, ["ls-tree", "-r", "-z", "--name-only", sha, "--", literal(dir)]);
	return out.split("\0").filter(Boolean);
}

export async function isAncestor(mirror: string, ancestor: string, descendant: string): Promise<boolean> {
	try {
		await git(mirror, ["merge-base", "--is-ancestor", ancestor, descendant]);
		return true;
	} catch {
		return false;
	}
}

/**
 * The author's commit messages in `from..to` (merge commits left out), newest first, for reviewer prompts. Bounded to
 * `maxChars`, cut between messages; empty when git fails (the messages are context, not required).
 */
export async function commitMessages(mirror: string, from: string, to: string, maxChars = 4000): Promise<string> {
	const out = await git(mirror, [
		"log",
		"--no-merges",
		"--max-count=50",
		"--format=%s%n%n%b%x1e",
		`${from}..${to}`,
	]).catch(() => "");
	const msgs = out
		.split("\x1e")
		.map((m) => m.trim())
		.filter(Boolean);
	const kept: string[] = [];
	let size = 0;
	for (const m of msgs) {
		const text = m.length > maxChars ? `${m.slice(0, maxChars - 1)}…` : m;
		if (kept.length && size + text.length + 5 > maxChars) break;
		kept.push(text);
		size += text.length + 5;
	}
	const more = msgs.length - kept.length;
	return kept.join("\n---\n") + (more > 0 ? `\n--- … (${more} more commit(s) not shown)` : "");
}
