/**
 * Local repository inspection, ref listing, default scope selection, and review-time code/diff context capture.
 * Single owner shared by `src/local/review.ts`, `src/cli.ts`, and `src/tui/`.
 */
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { contain, readContainedFile } from "../core/files.ts";
import { redactSecrets } from "../core/redact.ts";
import { parseUnifiedDiff } from "../git/diff.ts";
import { git, prDiff, showFile } from "../git/workspace.ts";
import { localRepoId } from "../review/pipeline.ts";
import type { LocalFinding, LocalFindingContext, LocalFindingContextLine, LocalReviewScope } from "./types.ts";

export type DirtyCounts = {
	staged: number;
	unstaged: number;
	untracked: number;
	total: number;
};

export type RepoInspection =
	| { kind: "not-git"; path: string }
	| {
			kind: "repo";
			top: string;
			realTop: string;
			repoId: string;
			repoName: string;
			branch: string;
			headSha?: string;
			unbornHead: boolean;
			baseRef?: string;
			dirty: DirtyCounts;
			untrackedPaths: string[];
			mergeOrRebase?: "merge" | "rebase";
	  };

/** origin's default branch (`origin/main`), else a local main or master; undefined when none resolves. */
export async function findDefaultBase(top: string): Promise<string | undefined> {
	const remote = (await git(top, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""))
		.trim()
		.replace(/^refs\/remotes\//, "");
	if (remote) return remote;
	for (const b of ["main", "master"]) {
		if ((await git(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${b}`]).catch(() => "")).trim()) return b;
	}
	return undefined;
}

/** Like `findDefaultBase`, throwing a clear error when no base branch can be inferred. */
export async function defaultBase(top: string): Promise<string> {
	const b = await findDefaultBase(top);
	if (!b) throw new Error("can't tell the base branch: pass --base <ref>");
	return b;
}

/** Shared default scope for TUI launch and `--agent`: `working-tree` when dirty (including untracked), else `committed`. */
export function defaultLocalScope(dirtyTotal: number): LocalReviewScope {
	return dirtyTotal > 0 ? "working-tree" : "committed";
}

/** Parse NUL-delimited `git status --porcelain=v1 -z --untracked-files=normal`. */
export function parsePorcelainZ(out: string): { dirty: DirtyCounts; untrackedPaths: string[] } {
	let staged = 0;
	let unstaged = 0;
	let untracked = 0;
	const untrackedPaths: string[] = [];
	const parts = out.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry || entry.length < 4) continue;
		const x = entry[0] ?? " ";
		const y = entry[1] ?? " ";
		const path = entry.slice(3);
		if (x === "?" && y === "?") {
			untracked++;
			untrackedPaths.push(path);
			continue;
		}
		if (x !== " " && x !== "!") staged++;
		if (y !== " " && y !== "!") unstaged++;
		// rename/copy records emit a second NUL-terminated original path
		if (x === "R" || x === "C" || y === "R" || y === "C") i++;
	}
	return { dirty: { staged, unstaged, untracked, total: staged + unstaged + untracked }, untrackedPaths };
}

/** Non-throwing inspection of any path for TUI Home and CLI auto-scope. */
export async function inspectLocalRepo(path: string): Promise<RepoInspection> {
	const top = (await git(path, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) return { kind: "not-git", path };
	const realTop = realpathSync(top);
	const repoId = localRepoId(realTop);
	const repoName = basename(realTop) || "repo";
	const [headShaRaw, symRefRaw, baseRef, statusRaw, gitDirRaw] = await Promise.all([
		git(realTop, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch(() => ""),
		git(realTop, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
		findDefaultBase(realTop),
		git(realTop, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]).catch(() => ""),
		git(realTop, ["rev-parse", "--path-format=absolute", "--git-dir"]).catch(() => ""),
	]);
	const headSha = headShaRaw.trim() || undefined;
	const unbornHead = !headSha;
	const branch = symRefRaw.trim() || (headSha ? headSha.slice(0, 7) : "HEAD");
	const { dirty, untrackedPaths } = parsePorcelainZ(statusRaw);
	const gitDir = gitDirRaw.trim();
	let mergeOrRebase: "merge" | "rebase" | undefined;
	if (gitDir) {
		if (existsSync(join(gitDir, "MERGE_HEAD"))) mergeOrRebase = "merge";
		else if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply")))
			mergeOrRebase = "rebase";
	}
	return {
		kind: "repo",
		top,
		realTop,
		repoId,
		repoName,
		branch,
		...(headSha ? { headSha } : {}),
		unbornHead,
		...(baseRef ? { baseRef } : {}),
		dirty,
		untrackedPaths,
		...(mergeOrRebase ? { mergeOrRebase } : {}),
	};
}

/** List local branches, remote branches, and recent tags for TUI ref pickers. */
export async function listLocalRefs(repoTop: string): Promise<string[]> {
	const out = await git(repoTop, [
		"for-each-ref",
		"--sort=-committerdate",
		"--format=%(refname:short)",
		"refs/heads",
		"refs/remotes",
		"refs/tags",
	]).catch(() => "");
	const seen = new Set<string>();
	const refs: string[] = [];
	for (const line of out.split("\n")) {
		const ref = line.trim();
		if (!ref || ref.endsWith("/HEAD") || seen.has(ref)) continue;
		seen.add(ref);
		refs.push(ref);
	}
	return refs;
}

const LOCKFILE_RE =
	/(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock)$/i;

/**
 * Capture bounded, secret-redacted code & diff snippets for each finding while the mirror is live, so persisted
 * history is self-contained even after working-tree edits or WIP ref cleanup.
 */
export async function captureFindingContexts(
	mirror: string,
	mergeBase: string,
	headSha: string,
	findings: readonly LocalFinding[],
	contextRadius = 5,
): Promise<void> {
	if (findings.length === 0) return;
	const uniquePaths = [
		...new Set(
			findings
				.filter((f) => f.line > 0 && !(f.source.toLowerCase().includes("osv") && LOCKFILE_RE.test(f.path)))
				.map((f) => f.path),
		),
	];
	if (uniquePaths.length === 0) return;

	const diffText = await prDiff(mirror, mergeBase, headSha, uniquePaths).catch(() => "");
	const parsed = parseUnifiedDiff(diffText);
	const addedByPath = new Map<string, Set<number>>();
	const deletedByPath = new Map<string, Set<number>>();
	for (const file of parsed) {
		const key = file.newPath ?? file.oldPath;
		if (!key) continue;
		const added = new Set<number>();
		const deleted = new Set<number>();
		for (const h of file.hunks) {
			for (const n of h.added) added.add(n);
			for (const o of h.deleted) deleted.add(o);
		}
		addedByPath.set(key, added);
		deletedByPath.set(key, deleted);
	}

	const pemBlockRe = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
	const fileCache = new Map<string, string[] | undefined>();
	const loadLines = async (sha: string, path: string): Promise<string[] | undefined> => {
		const k = `${sha}:${path}`;
		if (fileCache.has(k)) return fileCache.get(k);
		const text = await showFile(mirror, sha, path).catch(() => undefined);
		// Redact multi-line PEM blocks before splitting while preserving exact line count so line numbers stay accurate.
		const safeText = text?.replace(pemBlockRe, (m) =>
			m
				.split("\n")
				.map(() => "[REDACTED]")
				.join("\n"),
		);
		const lines = safeText !== undefined ? safeText.split("\n") : undefined;
		fileCache.set(k, lines);
		return lines;
	};

	for (const f of findings) {
		if (f.line <= 0) continue;
		if (f.source.toLowerCase().includes("osv") && LOCKFILE_RE.test(f.path)) continue;
		const sha = f.side === "LEFT" ? mergeBase : headSha;
		const lines = await loadLines(sha, f.path);
		if (!lines || lines.length === 0) continue;
		const start = Math.max(1, f.line - contextRadius);
		const end = Math.min(lines.length, Math.max(f.line, f.endLine) + contextRadius);
		// cap total snippet lines so huge multi-hundred-line ranges don't bloat saved JSON
		const cappedEnd = Math.min(end, start + 29);
		const diffSet = f.side === "LEFT" ? deletedByPath.get(f.path) : addedByPath.get(f.path);
		const mark: "+" | "-" = f.side === "LEFT" ? "-" : "+";
		const out: LocalFindingContextLine[] = [];
		for (let no = start; no <= cappedEnd; no++) {
			const raw = lines[no - 1] ?? "";
			const text = redactSecrets(raw.replace(/\t/g, "  ")).slice(0, 240);
			const diff: "+" | "-" | " " = diffSet?.has(no) ? mark : " ";
			out.push({ no, text, diff });
		}
		const ctx: LocalFindingContext = { startLine: start, lines: out };
		f.context = ctx;
	}
}

/** Check whether a finding's file still exists on disk and roughly matches its captured snippet before `$EDITOR` jump. */
export async function checkLiveFileDrift(
	repoTop: string,
	finding: LocalFinding,
): Promise<"ok" | "modified" | "deleted"> {
	try {
		const realRoot = await fs.realpath(repoTop);
		const absPath = contain(realRoot, finding.path);
		const st = await fs.stat(absPath);
		if (!st.isFile()) return "deleted";
	} catch {
		return "deleted";
	}
	if (!finding.context || finding.context.lines.length === 0) return "ok";
	const live = await readContainedFile(repoTop, finding.path);
	// File exists on disk (verified above) but is larger than the 2 MB read cap — skip drift check, allow editor jump.
	if (live === undefined) return "ok";
	const liveLines = live.split("\n");
	const target = finding.context.lines.find((l) => l.no === finding.line) ?? finding.context.lines[0];
	if (!target) return "ok";
	const current = (liveLines[target.no - 1] ?? "").replace(/\t/g, "  ").slice(0, 240);
	return current === target.text ? "ok" : "modified";
}
