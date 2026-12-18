/**
 * Git plumbing: one bare mirror per repo, one worktree per (PR, generation). All git calls use argv (no shell),
 * `--no-pager`, no external diff/textconv, and an askpass-free credential header so tokens never land in
 * remotes, URLs, or the worktree config.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs, lstatSync, mkdirSync, openSync, closeSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { hostProcessEnv } from "../config/env.ts";
import { errorCode, errorMessage, isRecord, serializeError } from "../core/errors.ts";
import { KeyedQueue } from "../core/keyed-queue.ts";
import { redactSecrets } from "../core/redact.ts";
import { log } from "../log.ts";
import { removeTree } from "../tooluser.ts";

const run = promisify(execFile);
const MAX_BUFFER = 256 << 20;
const TIMEOUT_MS = 15 * 60_000;

export type GitPlumbingEnv = Partial<
	Record<
		| "GIT_DIR"
		| "GIT_WORK_TREE"
		| "GIT_INDEX_FILE"
		| "GIT_AUTHOR_NAME"
		| "GIT_AUTHOR_EMAIL"
		| "GIT_AUTHOR_DATE"
		| "GIT_COMMITTER_NAME"
		| "GIT_COMMITTER_EMAIL"
		| "GIT_COMMITTER_DATE",
		string
	>
>;

/**
 * Run git. The auth header travels in the child's environment (GIT_CONFIG_*), never argv, scoped to `url` when given.
 * Global and system config are ignored, so a service account's `diff.noprefix` or `url.*.insteadOf` can't change
 * output or redirect the header. Errors are redacted, since Node puts argv and stderr into the message.
 */
export async function git(
	cwd: string,
	args: readonly string[],
	opts: { token?: string; url?: string; signal?: AbortSignal; env?: GitPlumbingEnv } = {},
): Promise<string> {
	const host = hostProcessEnv();
	const auth: Record<string, string> = opts.token
		? {
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: opts.url ? `http.${opts.url}.extraHeader` : "http.extraHeader",
				GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${opts.token}`).toString("base64")}`,
			}
		: {};
	const extraEnv: Record<string, string> = {};
	if (opts.env) {
		for (const [k, v] of Object.entries(opts.env)) {
			if (v !== undefined) extraEnv[k] = v;
		}
	}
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
					PATH: host.sanitizedPath,
					HOME: host.home,
					GIT_TERMINAL_PROMPT: "0",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					LC_ALL: "C",
					...auth,
					...extraEnv,
				},
			},
		);
		return stdout;
	} catch (e: unknown) {
		const safe = new Error(redactSecrets(errorMessage(e)));
		const stderr = isRecord(e) && typeof e.stderr === "string" ? e.stderr : "";
		const signal = isRecord(e) && typeof e.signal === "string" ? e.signal : undefined;
		Object.assign(safe, {
			code: errorCode(e),
			stderr: redactSecrets(stderr),
			...(signal !== undefined ? { signal } : {}),
		});
		throw safe;
	}
}

/**
 * Narrow read-only git helper that keeps the user's real git config intact (so global excludes, `.git/info/exclude`,
 * and LFS clean filters match what `git status` sees). Used ONLY for read-only working-tree discovery.
 */
async function repoGit(
	cwd: string,
	args: readonly string[],
	stdin?: Buffer | string,
	extraEnv?: Record<string, string>,
): Promise<Buffer> {
	const host = hostProcessEnv();
	return new Promise<Buffer>((resolveP, rejectP) => {
		const child = spawn("git", ["-c", "core.quotepath=off", "--no-pager", ...args], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				PATH: host.sanitizedPath,
				HOME: host.home,
				...(host.xdgConfigHome ? { XDG_CONFIG_HOME: host.xdgConfigHome } : {}),
				...(host.gitConfigGlobal ? { GIT_CONFIG_GLOBAL: host.gitConfigGlobal } : {}),
				GIT_TERMINAL_PROMPT: "0",
				LC_ALL: "C",
				...extraEnv,
			},
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => out.push(c));
		child.stderr.on("data", (c: Buffer) => err.push(c));
		child.on("error", (e) => rejectP(new Error(redactSecrets(errorMessage(e)))));
		child.on("close", (code) => {
			if (code === 0) resolveP(Buffer.concat(out));
			else
				rejectP(new Error(redactSecrets(Buffer.concat(err).toString("utf8").trim() || `git exited ${String(code)}`)));
		});
		child.stdin.on("error", () => undefined);
		if (stdin !== undefined) child.stdin.end(stdin);
		else child.stdin.end();
	});
}

/** Run scrubbed git plumbing with explicit stdin (used for `update-index -z --stdin` and `hash-object -w --stdin`). */
async function gitWithStdin(
	cwd: string,
	args: readonly string[],
	stdin: Buffer | string,
	env?: GitPlumbingEnv,
): Promise<string> {
	const host = hostProcessEnv();
	const extraEnv: Record<string, string> = {};
	if (env) {
		for (const [k, v] of Object.entries(env)) {
			if (v !== undefined) extraEnv[k] = v;
		}
	}
	return new Promise<string>((resolveP, rejectP) => {
		const child = spawn("git", ["-c", "core.quotepath=off", "-c", "core.symlinks=false", "--no-pager", ...args], {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				PATH: host.sanitizedPath,
				HOME: host.home,
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				LC_ALL: "C",
				...extraEnv,
			},
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => out.push(c));
		child.stderr.on("data", (c: Buffer) => err.push(c));
		child.on("error", (e) => rejectP(new Error(redactSecrets(errorMessage(e)))));
		child.on("close", (code) => {
			if (code === 0) resolveP(Buffer.concat(out).toString("utf8"));
			else
				rejectP(new Error(redactSecrets(Buffer.concat(err).toString("utf8").trim() || `git exited ${String(code)}`)));
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(stdin);
	});
}

const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
const UNTRACKED_SECRET_RE =
	/(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks|sqlite3?|db))$/i;

function looksBinary(absPath: string): boolean {
	const fd = openSync(absPath, "r");
	try {
		const buf = Buffer.alloc(8192);
		const n = readSync(fd, buf, 0, buf.length, 0);
		for (let i = 0; i < n; i++) {
			if (buf[i] === 0) return true;
		}
		return false;
	} finally {
		closeSync(fd);
	}
}

export type WorkingTreeSnapshot = {
	readonly sha: string;
	readonly dirty: boolean;
	readonly includedUntracked: string[];
	readonly skippedUntracked: string[];
};

export type Checkout = {
	readonly mirror: string;
	readonly worktree: string;
	readonly headSha: string;
	readonly baseSha: string;
	readonly mergeBase: string;
};

export type LocalRefTarget = {
	readonly ref: string;
	readonly sha: string;
	readonly expr: string;
	readonly label: string;
};

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_");

export class Workspace {
	readonly #mirrors: string;
	readonly #worktrees: string;
	readonly #locks = new KeyedQueue();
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
	fetch(fullName: string, cloneUrl: string, token: string | undefined, refs: readonly string[]): Promise<string> {
		const mirror = this.mirrorPath(fullName);
		return this.#locks.run(mirror, () => this.#fetch(mirror, cloneUrl, token, refs));
	}

	/**
	 * Ensure a local repository's target commits exist in the bare mirror and pin them under `targets[].ref`.
	 * Skips fetching when all target commits are already present; otherwise fetches only the targeted symbolic refs
	 * before falling back to a full branch/remote fetch for expressions like `HEAD~2`. Serialized per mirror.
	 */
	syncLocalRefs(fullName: string, repoTop: string, targets: readonly LocalRefTarget[]): Promise<string> {
		const mirror = this.mirrorPath(fullName);
		return this.#locks.run(mirror, async () => {
			const hasCommit = (sha: string) =>
				git(mirror, ["cat-file", "-e", `${sha}^{commit}`])
					.then(() => true)
					.catch(() => false);
			const isInitialized = () => existsSync(join(mirror, "HEAD")) && existsSync(join(mirror, "objects"));
			const haveAll = async () =>
				isInitialized() && (await Promise.all(targets.map((t) => hasCommit(t.sha)))).every(Boolean);

			if (!(await haveAll())) {
				const symRef = (expr: string) =>
					expr === "HEAD"
						? Promise.resolve("HEAD")
						: git(repoTop, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "--end-of-options", expr])
								.then((s) => {
									const r = s.trim();
									return r === "HEAD" || r.startsWith("refs/") ? r : "";
								})
								.catch(() => "");
				const syms = await Promise.all(targets.map((t) => symRef(t.expr)));
				const targeted = targets.flatMap((t, idx) => (syms[idx] ? [`+${syms[idx]}:${t.ref}`] : []));
				if (targeted.length > 0) {
					await this.#fetch(mirror, repoTop, undefined, targeted).catch(() => undefined);
				}
				if (!(await haveAll())) {
					await this.#fetch(mirror, repoTop, undefined, [
						"+HEAD:refs/bb/local/fetched/HEAD",
						"+refs/heads/*:refs/bb/local/fetched/heads/*",
						"+refs/remotes/*:refs/bb/local/fetched/remotes/*",
					]);
				}
			}

			await Promise.all(
				targets.map(async (t) => {
					if (!(await hasCommit(t.sha))) {
						throw new Error(
							`\`${t.label}\` (${t.sha.slice(0, 7)}) isn't on any branch of ${repoTop}: put it on one, or pass a branch`,
						);
					}
					await git(mirror, ["update-ref", t.ref, t.sha]);
				}),
			);
			return mirror;
		});
	}

	/**
	 * Snapshot staged, unstaged, and guarded untracked working-tree changes directly into Bumblebee's bare mirror
	 * without writing a single byte to `repoTop` or its `.git` directory. Uses `repoTop`'s real git config read-only
	 * so `.gitignore`, `.git/info/exclude`, global excludes, and clean LFS filters behave exactly like `git status`.
	 * Produces a deterministic commit SHA for identical `(parentSha, working tree)` contents.
	 */
	snapshotWorkingTree(
		fullName: string,
		repoTop: string,
		parentSha: string,
		opts: { includeUntracked: boolean; subject: string },
	): Promise<WorkingTreeSnapshot> {
		const mirror = this.mirrorPath(fullName);
		return this.#locks.run(mirror, async () => {
			// 1. Discover changed tracked paths (`--no-renames` so moved old paths are also removed) and untracked paths
			const [diffWtBuf, diffStagedBuf, untrackedBuf, autocrlf, filemode, ignorecase] = await Promise.all([
				repoGit(repoTop, ["diff", "--no-ext-diff", "--no-renames", "-z", "--name-only", parentSha]).catch(() =>
					Buffer.alloc(0),
				),
				repoGit(repoTop, ["diff", "--no-ext-diff", "--no-renames", "--cached", "-z", "--name-only", parentSha]).catch(
					() => Buffer.alloc(0),
				),
				opts.includeUntracked
					? repoGit(repoTop, ["ls-files", "-z", "--others", "--exclude-standard"]).catch(() => Buffer.alloc(0))
					: Promise.resolve(Buffer.alloc(0)),
				repoGit(repoTop, ["config", "--get", "core.autocrlf"])
					.then((b) => b.toString("utf8").trim())
					.catch(() => ""),
				repoGit(repoTop, ["config", "--get", "core.filemode"])
					.then((b) => b.toString("utf8").trim())
					.catch(() => ""),
				repoGit(repoTop, ["config", "--get", "core.ignorecase"])
					.then((b) => b.toString("utf8").trim())
					.catch(() => ""),
			]);

			const trackedSet = new Set<string>();
			for (const buf of [diffWtBuf, diffStagedBuf]) {
				for (const p of buf.toString("utf8").split("\0")) {
					if (p) trackedSet.add(p);
				}
			}

			const includedUntracked: string[] = [];
			const skippedUntracked: string[] = [];
			const rawUntracked = untrackedBuf.toString("utf8").split("\0").filter(Boolean);
			for (const rawPath of rawUntracked) {
				const p = rawPath.replace(/\/+$/, "");
				if (!p || trackedSet.has(p)) continue;
				const abs = join(repoTop, p);
				let st;
				try {
					st = lstatSync(abs);
				} catch {
					continue;
				}
				// Skip nested git repos / directories (subproject gitlinks) and special files (FIFO/socket/device)
				if (st.isDirectory()) {
					skippedUntracked.push(`${p}/ (nested git repo)`);
					continue;
				}
				if (!st.isFile() && !st.isSymbolicLink()) {
					skippedUntracked.push(`${p} (special file)`);
					continue;
				}
				if (UNTRACKED_SECRET_RE.test(p)) {
					skippedUntracked.push(`${p} (secret-named file)`);
					continue;
				}
				if (st.isFile()) {
					if (st.size > MAX_UNTRACKED_BYTES) {
						skippedUntracked.push(`${p} (>2 MB)`);
						continue;
					}
					if (st.size > 0) {
						try {
							if (looksBinary(abs)) {
								skippedUntracked.push(`${p} (binary)`);
								continue;
							}
						} catch {
							skippedUntracked.push(`${p} (unreadable)`);
							continue;
						}
					}
				}
				includedUntracked.push(p);
			}

			// Filter tracked paths: skip true submodules (mode 160000 in parent); remove replaced-by-directory files to avoid D/F conflict
			const trackedPaths: string[] = [];
			const dfRemovedPaths: string[] = [];
			for (const p of trackedSet) {
				const abs = join(repoTop, p);
				try {
					if (lstatSync(abs).isDirectory()) {
						const parentEntry = (
							await git(mirror, ["ls-tree", "-z", parentSha, "--", literal(p)]).catch(() => "")
						).trim();
						if (parentEntry.startsWith("160000 ")) {
							skippedUntracked.push(`${p}/ (submodule)`);
						} else {
							dfRemovedPaths.push(p);
						}
						continue;
					}
				} catch {
					// deleted on disk — keep so update-index --remove deletes it from the temp index
				}
				trackedPaths.push(p);
			}

			if (trackedPaths.length === 0 && dfRemovedPaths.length === 0 && includedUntracked.length === 0) {
				return { sha: parentSha, dirty: false, includedUntracked, skippedUntracked };
			}

			// Detect gitattributes `filter` on modified tracked regular files (never symlinks — Git never filters symlinks)
			const filteredPaths = new Set<string>();
			if (trackedPaths.length > 0) {
				const attrOut = await repoGit(
					repoTop,
					["check-attr", "--stdin", "-z", "filter"],
					`${trackedPaths.join("\0")}\0`,
				).catch(() => Buffer.alloc(0));
				const parts = attrOut.toString("utf8").split("\0");
				for (let i = 0; i + 2 < parts.length; i += 3) {
					const path = parts[i];
					const val = parts[i + 2];
					if (!path || !val || val === "unspecified" || val === "unset") continue;
					try {
						if (lstatSync(join(repoTop, path)).isFile()) filteredPaths.add(path);
					} catch {
						// deleted file goes through normal update-index --remove
					}
				}
			}

			const tmpIndex = join(tmpdir(), `bb-idx-${process.pid}-${randomUUID().slice(0, 8)}`);
			const repoCfgFlags = [
				"-c",
				"core.bare=false",
				"-c",
				"core.fsmonitor=false",
				...(autocrlf ? ["-c", `core.autocrlf=${autocrlf}`] : []),
				...(filemode ? ["-c", `core.filemode=${filemode}`] : []),
				...(ignorecase ? ["-c", `core.ignorecase=${ignorecase}`] : []),
			];
			const plumbingEnv: GitPlumbingEnv = {
				GIT_DIR: mirror,
				GIT_WORK_TREE: repoTop,
				GIT_INDEX_FILE: tmpIndex,
			};

			try {
				await git(mirror, [...repoCfgFlags, "read-tree", parentSha], { env: plumbingEnv });

				// Remove tracked files that were replaced by directories BEFORE adding files beneath them (prevents D/F conflict)
				if (dfRemovedPaths.length > 0) {
					await gitWithStdin(
						repoTop,
						[...repoCfgFlags, "update-index", "-z", "--force-remove", "--stdin"],
						`${dfRemovedPaths.join("\0")}\0`,
						plumbingEnv,
					);
				}

				const normalPaths = [...trackedPaths.filter((p) => !filteredPaths.has(p)), ...includedUntracked];
				if (normalPaths.length > 0) {
					await gitWithStdin(
						repoTop,
						[...repoCfgFlags, "update-index", "-z", "--add", "--remove", "--replace", "--stdin"],
						`${normalPaths.join("\0")}\0`,
						plumbingEnv,
					);
				}

				// Hash modified filtered tracked regular files through the repo's real clean filter directly into mirror's object store
				for (const p of filteredPaths) {
					const abs = join(repoTop, p);
					try {
						const rawFiltered = await repoGit(repoTop, ["hash-object", "-w", "--path", p, abs], undefined, {
							GIT_OBJECT_DIRECTORY: join(mirror, "objects"),
						});
						const blobSha = rawFiltered.toString("utf8").trim();
						if (!blobSha) continue;
						const st = lstatSync(abs);
						const mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
						await git(
							mirror,
							[...repoCfgFlags, "update-index", "--add", "--replace", "--cacheinfo", `${mode},${blobSha},${p}`],
							{
								env: plumbingEnv,
							},
						);
					} catch {
						skippedUntracked.push(`${p} (filtered/LFS file)`);
					}
				}

				const treeSha = (await git(mirror, [...repoCfgFlags, "write-tree"], { env: plumbingEnv })).trim();
				const parentTree = (await git(mirror, ["rev-parse", `${parentSha}^{tree}`])).trim();
				if (treeSha === parentTree) {
					return { sha: parentSha, dirty: false, includedUntracked, skippedUntracked };
				}

				const wipSha = (
					await git(mirror, ["commit-tree", treeSha, "-p", parentSha, "-m", opts.subject], {
						env: {
							GIT_DIR: mirror,
							GIT_AUTHOR_NAME: "Bumblebee Local",
							GIT_AUTHOR_EMAIL: "local@bumblebee",
							GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
							GIT_COMMITTER_NAME: "Bumblebee Local",
							GIT_COMMITTER_EMAIL: "local@bumblebee",
							GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
						},
					})
				).trim();
				await git(mirror, ["update-ref", `refs/bb/local/wip/${wipSha}`, wipSha]);
				return { sha: wipSha, dirty: true, includedUntracked, skippedUntracked };
			} finally {
				rmSync(tmpIndex, { force: true });
			}
		});
	}

	/** Best-effort safe mirror object prune (never `--expire=now`, safe under concurrent processes). */
	async pruneMirror(fullName: string): Promise<void> {
		const mirror = this.mirrorPath(fullName);
		if (!existsSync(join(mirror, "objects"))) return;
		await git(mirror, ["prune", "--expire=7.days.ago"]).catch(() => undefined);
	}

	async #fetch(mirror: string, cloneUrl: string, token: string | undefined, refs: readonly string[]): Promise<string> {
		mkdirSync(mirror, { recursive: true });
		const initialized = existsSync(join(mirror, "HEAD")) && existsSync(join(mirror, "objects"));
		if (!initialized) {
			// Match SHA-256 object format for local repos (e.g. `git init --object-format=sha256`) when creating a fresh mirror.
			let objectFormat: string | undefined;
			if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(cloneUrl) && !cloneUrl.startsWith("git@")) {
				const fmt = (await git(cloneUrl, ["rev-parse", "--show-object-format"]).catch(() => "")).trim();
				if (fmt === "sha256" || fmt === "sha1") objectFormat = fmt;
			}
			await git(mirror, ["init", "--bare", "-q", ...(objectFormat ? [`--object-format=${objectFormat}`] : [])]);
			await git(mirror, ["config", "remote.origin.url", cloneUrl]);
			await git(mirror, ["config", "gc.auto", "0"]);
		}
		await retireConflictingRefs(mirror, refs);
		// fetch the current URL directly (not the stored remote) with the header scoped to it
		await git(mirror, ["fetch", "-q", "--no-tags", "--prune", cloneUrl, ...refs], {
			...(token !== undefined ? { token } : {}),
			url: cloneUrl,
		});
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
		// clean worktree and per-checkout scratch independently so a failure in one doesn't orphan the other
		const results = await Promise.allSettled([
			fs.rm(checkout.worktree, { recursive: true, force: true }),
			removeTree(`${checkout.worktree}.scratch`),
		]);
		const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
		if (rejected) throw rejected.reason;
	}

	/** Remove worktrees older than `maxAgeMs` (nightly prune). */
	async prune(maxAgeMs: number, now = Date.now()): Promise<string[]> {
		const removed: string[] = [];
		for (const entry of await fs.readdir(this.#worktrees)) {
			const p = join(this.#worktrees, entry);
			const st = await fs.stat(p).catch(() => undefined);
			if (st && now - st.mtimeMs > maxAgeMs) {
				// scratch and design dirs beside worktrees hold tool-user output; isolate per entry so one failure never stalls pruning
				try {
					await removeTree(p);
					removed.push(entry);
				} catch (e: unknown) {
					log.warn({ entry, err: serializeError(e) }, "failed to prune old worktree");
				}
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
	const dsts = refs.map((r) => r.split(":")[1]).filter((d): d is string => Boolean(d));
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

/** True when `fromSha` is an ancestor of `toSha` with no merge commits in `fromSha..toSha`. Returns false on git failure. */
export async function isLinearHistory(repo: string, fromSha: string, toSha: string): Promise<boolean> {
	if (fromSha === toSha) return true;
	if (!(await isAncestor(repo, fromSha, toSha))) return false;
	try {
		const merges = (await git(repo, ["rev-list", "--merges", "--max-count=1", `${fromSha}..${toSha}`])).trim();
		return merges === "";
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
