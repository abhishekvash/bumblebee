/**
 * The review pipeline, as phase functions the durable `bb.review` task calls in order. Each phase's output is
 * checkpointed by the task (task-scoped doc), so a restart resumes at the next phase without redoing work.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { type BaseConfig, loadBaseConfig, matchesAny } from "../config/repo-config.ts";
import { errorMessage } from "../core/errors.ts";
import type { Finding } from "../core/finding.ts";
import { redactSecrets } from "../core/redact.ts";
import { git, isLinearHistory, prDiff, type Workspace } from "../git/workspace.ts";
import { graphFor } from "../index/imports.ts";
import { binResolver, runScanners, type ScannerSettings, scannersFor } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import { toolDir } from "../tooluser.ts";
import { fileWeights, hugeNonCode } from "./areas.ts";
import { runChecks } from "./checks.ts";
import { buildPlan, type PlanInput, type PlanSettings, type ReviewPlan } from "./plan.ts";

/**
 * Changed paths from Git's NUL-delimited inventory (new path for renames, old path for deletions). Unlike the patch
 * parser, it can't lose a path with spaces whose diff has no ---/+++ lines (binary or mode-only changes).
 */
export async function changedPathsOf(mirror: string, from: string, to: string): Promise<string[]> {
	const out = await git(mirror, ["diff", "--no-ext-diff", "-z", "--name-status", "-M", `${from}..${to}`]);
	return namesFromNameStatusZ(out);
}
/** Every path the PR touches, including the old path of a rename or copy (moving a protected file is touching it). */
export async function touchedPathsOf(mirror: string, from: string, to: string): Promise<string[]> {
	const out = await git(mirror, ["diff", "--no-ext-diff", "-z", "--name-only", "--no-renames", `${from}..${to}`]);
	return [...new Set(out.split("\0").filter(Boolean))];
}
export function namesFromNameStatusZ(out: string): string[] {
	const parts = out.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < parts.length - 1;) {
		const status = parts[i++];
		if (!status) continue;
		// renames and copies carry two paths: old, new
		if (status.startsWith("R") || status.startsWith("C")) i++;
		const path = parts[i++];
		if (path) paths.push(path);
	}
	return [...new Set(paths)];
}

export type Prepared = {
	/** owner/repo */
	repo: string;
	worktree: string;
	mirror: string;
	mergeBase: string;
	headSha: string;
	baseSha: string;
	changedPaths: string[];
	deltaPaths: string[];
	/** Incremental only: paths the delta touched that left the PR (fully reverted). */
	revertedPaths?: string[];
	deltaFrom: string;
	incremental: boolean;
	diff: string;
	base: BaseConfig;
	/** The review plan: areas and prompt-sized units every code-reading stage shares (review/plan.ts). */
	plan: ReviewPlan;
	/** Incremental only: paths no reviewer read in the last review, reviewed whole (from the merge base) this time. */
	carriedPaths?: string[];
	/** Set when the PR targets a non-default branch (config was read from the default branch). */
	stackedOn?: string;
	/** Tip of the default branch, freshly fetched (the trusted config commit). */
	defaultSha: string;
};

/**
 * Where the code under review comes from. `prepare` turns it into a checkout and a trusted config commit; callers
 * never deal with refspecs, worktree names or which branch policy is read from.
 *
 *   pr:    a GitHub pull request (head fetched from `refs/pull/<n>/head`; policy from the target branch's tip, or
 *          the default branch's for a stacked PR);
 *   local: a branch of a repository on this machine (`head` and `base` are any commit: `HEAD`, `feat`,
 *          `origin/main`, `HEAD~2`); policy from `base`, which the branch under review can't change.
 */
export type ReviewSource =
	| {
			kind: "pr";
			/** owner/repo */
			repo: string;
			cloneUrl: string;
			token?: string;
			number: number;
			generation: number;
			headSha: string;
			baseSha: string;
			baseRef: string;
			/** Default branch of the repo; when the PR targets another branch (a stacked PR), config is read from here. */
			defaultBranch?: string;
	  }
	| {
			kind: "local";
			/** The repository's working directory (or any path inside it). */
			path: string;
			/** Commit expressions: `HEAD`, a branch, `origin/main`, `HEAD~2`, a sha. */
			head: string;
			base: string;
			/** Optional original ref expressions when `head`/`base` were pre-resolved to SHAs. */
			headRef?: string;
			baseRef?: string;
			/**
			 * True when `head` is a pre-snapshotted WIP commit already residing in Bumblebee's bare mirror
			 * (created once before `openRun()` so rate-limit retries never re-snapshot or drift).
			 */
			headInMirror?: boolean;
			/**
			 * When `lastReviewedSha` is a synthetic WIP snapshot (not a direct ancestor of `head`), verify linear
			 * history (no merge commits) between the real `HEAD` commits `from..to` on the mirror before allowing a tree
			 * delta against `lastReviewedSha`. Still falls back to full if `lastReviewedSha` is missing or not linear.
			 */
			deltaLineage?: { readonly from: string; readonly to: string };
			/**
			 * Optional separate trusted policy base commit/ref (used in `uncommitted-only` mode so policy comes from
			 * the default branch rather than the branch under review's `HEAD`).
			 */
			policyBase?: string;
			policyBaseRef?: string;
			/**
			 * Names the run's worktree and refs. A stopped review's next run reuses it (src/local/run.ts), and only one
			 * process runs a review at a time; a new review gets a new one.
			 */
			run: string;
	  };

export type PrepareInput = {
	source: ReviewSource;
	lastReviewedSha: string | null;
	full: boolean;
	/** Paths no reviewer read in the last review (PrState.unreadPaths). */
	unreadPaths?: readonly string[];
	workspace: Workspace;
	atlasDir: string;
	planSettings?: PlanSettings;
	/** Optional semantic grouping callback for multi-unit PRs (called with the checked-out worktree + concerns). */
	semanticGroup?: (
		worktree: string,
		concerns: Parameters<NonNullable<PlanInput["semanticGroup"]>>[0],
	) => ReturnType<NonNullable<PlanInput["semanticGroup"]>>;
};

/** A source, fetched into its mirror: what the rest of `prepare` reviews. */
type Located = {
	repo: string;
	headSha: string;
	baseSha: string;
	worktreeName: string;
	/** The ref holding the trusted config commit. */
	policyRef: string;
	policyName: string;
	stackedOn?: string;
};

/** Fetch `source` into its mirror (git's error repeats its argv, which carries the auth header: always redacted). */
async function locate(source: ReviewSource, workspace: Workspace): Promise<Located> {
	const fetch = (repo: string, url: string, token: string | undefined, refs: string[]) =>
		workspace.fetch(repo, url, token, refs).catch((e: unknown) => {
			throw new Error(redactSecrets(errorMessage(e)));
		});
	if (source.kind === "pr") {
		const stacked = !!source.defaultBranch && source.defaultBranch !== source.baseRef;
		// config must come from a branch the PR author can't change: without the default branch that can't be checked
		if (!source.defaultBranch)
			throw new Error("the repository's default branch is unknown; can't pick a trusted config commit");
		await fetch(source.repo, source.cloneUrl, source.token, [
			`+refs/pull/${source.number}/head:refs/bb/pr/${source.number}`,
			`+refs/heads/${source.baseRef}:refs/bb/base/${source.baseRef}`,
			...(stacked ? [`+refs/heads/${source.defaultBranch}:refs/bb/base/${source.defaultBranch}`] : []),
		]);
		// For a stacked PR the target is the parent PR's branch (unmerged, same author): read config from the default
		// branch instead
		const policyName = stacked ? source.defaultBranch : source.baseRef;
		return {
			repo: source.repo,
			headSha: source.headSha,
			baseSha: source.baseSha,
			worktreeName: `pr${source.number}-g${source.generation}`,
			policyRef: `refs/bb/base/${policyName}`,
			policyName,
			...(stacked ? { stackedOn: source.baseRef } : {}),
		};
	}
	const top = (await git(source.path, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) throw new Error(`${source.path} is not inside a git repository`);
	const [headSha, baseSha, realTop] = await Promise.all([
		source.headInMirror ? Promise.resolve(source.head) : localCommit(top, source.head, "head"),
		localCommit(top, source.base, "base"),
		fs.realpath(top),
	]);
	const policySha = source.policyBase ? await localCommit(top, source.policyBase, "policy base") : baseSha;
	const names = localNames(realTop, headSha, source.run);
	const headExpr = source.headRef ?? source.head;
	const baseExpr = source.baseRef ?? source.base;
	const policyExpr = source.policyBaseRef ?? source.policyBase ?? baseExpr;
	const mirror = workspace.mirrorPath(names.repo);

	const targets = [
		...(source.headInMirror ? [] : [{ ref: names.headRef, sha: headSha, expr: headExpr, label: headExpr }]),
		{ ref: names.baseRef, sha: baseSha, expr: baseExpr, label: baseExpr },
		...(policySha !== baseSha ? [{ ref: names.policyRef, sha: policySha, expr: policyExpr, label: policyExpr }] : []),
	];
	await workspace.syncLocalRefs(names.repo, top, targets).catch((e: unknown) => {
		throw new Error(redactSecrets(errorMessage(e)));
	});
	if (source.headInMirror) {
		const present = await git(mirror, ["cat-file", "-e", `${headSha}^{commit}`])
			.then(() => true)
			.catch(() => false);
		if (!present)
			throw new Error(`pre-snapshotted working-tree commit \`${headSha.slice(0, 7)}\` is missing from mirror`);
		await git(mirror, ["update-ref", names.headRef, headSha]);
	}
	return {
		repo: names.repo,
		headSha,
		baseSha,
		worktreeName: names.worktree,
		policyRef: policySha !== baseSha ? names.policyRef : names.baseRef,
		policyName: policyExpr,
	};
}

/**
 * Snapshot a local repository's working tree ONCE before `openRun()` into Bumblebee's bare mirror, syncing
 * `parentSha` into the mirror first so `snapshotWorkingTree` always has the parent commit.
 */
export async function snapshotLocalWorkingTree(
	workspace: Workspace,
	realTop: string,
	parentSha: string,
	opts: { includeUntracked: boolean; subject: string },
) {
	const repo = localRepoId(realTop);
	const parentRef = `refs/bb/local/parent/${parentSha.slice(0, 12)}`;
	await workspace.syncLocalRefs(repo, realTop, [{ ref: parentRef, sha: parentSha, expr: "HEAD", label: "HEAD" }]);
	try {
		return await workspace.snapshotWorkingTree(repo, realTop, parentSha, opts);
	} finally {
		await git(workspace.mirrorPath(repo), ["update-ref", "-d", parentRef]).catch(() => undefined);
	}
}

/** Any commit expression (`HEAD`, `feat`, `origin/main`, `HEAD~2`, a sha) as a commit of the repository at `top`. */
export async function localCommit(top: string, name: string, what = "commit"): Promise<string> {
	const sha = (
		await git(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).catch(() => "")
	).trim();
	if (!sha) throw new Error(`${what} \`${name}\` is not a commit of ${top}`);
	return sha;
}

/** A local run's names in Bumblebee's mirror: its repo id, its worktree, and the refs pinning its commits. */
function localNames(realTop: string, headSha: string, run: string) {
	const repo = localRepoId(realTop);
	return {
		repo,
		worktree: `local-${headSha.slice(0, 8)}-${run}`,
		headRef: `refs/bb/local/run/${run}/head`,
		baseRef: `refs/bb/local/run/${run}/base`,
		policyRef: `refs/bb/local/run/${run}/policy`,
	};
}

/** Remove what `prepare` made for a local run (its worktree and pinned refs), however the run ended. */
export async function releaseLocal(
	workspace: Workspace,
	source: Extract<ReviewSource, { kind: "local" }>,
	headSha: string,
): Promise<void> {
	const top = (await git(source.path, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) return;
	const names = localNames(await fs.realpath(top), headSha, source.run);
	const mirror = workspace.mirrorPath(names.repo);
	await workspace
		.remove({ mirror, worktree: workspace.worktreePath(names.repo, names.worktree) })
		.catch(() => undefined);
	for (const ref of [
		names.headRef,
		names.baseRef,
		names.policyRef,
		...(source.headInMirror ? [`refs/bb/local/wip/${headSha}`] : []),
	])
		await git(mirror, ["update-ref", "-d", ref]).catch(() => undefined);
}

/**
 * Stable id for a local repository: `local/<name>-<hash of its path>`. One slash, like owner/repo: the import graph
 * and design index key their caches by `repo.replace("/", "__")`.
 */
export function localRepoId(realPath: string): string {
	const name = basename(realPath).replace(/[^\w.-]+/g, "-") || "repo";
	return `local/${name}-${createHash("sha256").update(realPath).digest("hex").slice(0, 8)}`;
}

export async function prepare(i: PrepareInput): Promise<Prepared> {
	const { workspace } = i;
	const at = await locate(i.source, workspace);
	const co = await workspace.checkout(at.repo, at.worktreeName, at.headSha, at.baseSha);
	const changedPaths = await changedPathsOf(co.mirror, co.mergeBase, at.headSha);
	let incremental = false;
	let deltaFrom = co.mergeBase;
	let deltaPaths = changedPaths;
	let revertedPaths: string[] = [];
	if (!i.full && i.lastReviewedSha && i.lastReviewedSha !== at.headSha) {
		// a merge in the range (the author merged the base branch in, "Update branch") brings upstream commits into
		// lastReviewed..head: an incremental review would review code the author didn't write. Review in full instead.
		const linear = await isLinearHistory(co.mirror, i.lastReviewedSha, at.headSha);
		const lineage = i.source.kind === "local" ? i.source.deltaLineage : undefined;
		const canDiffSnapshot =
			!linear &&
			lineage !== undefined &&
			(await isLinearHistory(co.mirror, lineage.from, lineage.to)) &&
			(await git(co.mirror, ["cat-file", "-e", `${i.lastReviewedSha}^{commit}`])
				.then(() => true)
				.catch(() => false));
		if (linear || canDiffSnapshot) {
			const delta = await changedPathsOf(co.mirror, i.lastReviewedSha, at.headSha);
			// fall back to full when the delta is most of the PR
			if (delta.length > 0 && delta.length <= Math.max(1, changedPaths.length * 0.5)) {
				incremental = true;
				deltaFrom = i.lastReviewedSha;
				deltaPaths = delta.filter((p) => changedPaths.includes(p));
				// paths the delta touched that are no longer in the PR (fully reverted): nothing to review there, but
				// their open ledger entries are reconciled (aggregate's `prPaths`)
				revertedPaths = delta.filter((p) => !changedPaths.includes(p));
			}
		}
	}
	// Config (policy: checks, scanner config, exclude, ai) comes from a commit the author can't change in this
	// review: the CURRENT tip of the target branch, so a check added after the branch was cut applies to it too. The
	// merge base is only for diffs and baselines. If the branch can't be resolved, fail: never fall back to a ref the
	// author controls.
	const configSha = (
		await git(co.mirror, ["rev-parse", "--verify", `${at.policyRef}^{commit}`]).catch(() => {
			throw new Error(`can't resolve ${at.policyName} to read trusted config`);
		})
	).trim();
	const base = await loadBaseConfig(co.mirror, configSha);
	// the whole PR's diff (anchors for inline comments) leaves out huge generated, lock or excluded files: no reviewer
	// reads them, and a few of them could overflow git's output buffer and fail the review on size alone
	const wholeWeights = await fileWeights(co.mirror, co.mergeBase, at.headSha);
	const bigNonCode = hugeNonCode(wholeWeights, (p) => matchesAny(p, base.config.exclude));
	const diff = await prDiff(co.mirror, co.mergeBase, at.headSha, [], bigNonCode);
	// paths no reviewer read last time are reviewed whole (from the merge base), also when this push touches them again:
	// their earlier changes were never read. A full review reads everything anyway
	const carried = incremental ? [...new Set(i.unreadPaths ?? [])].filter((p) => changedPaths.includes(p)) : [];
	const semanticGroup = base.config.enabled && base.config.ai ? i.semanticGroup : undefined;
	const plan = await buildPlan({
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		from: deltaFrom,
		head: at.headSha,
		deltaPaths,
		carried,
		exclude: base.config.exclude,
		checks: base.checks,
		wholeDiffChars: diff.length,
		bigNonCode,
		...(deltaFrom === co.mergeBase ? { precomputedWeights: wholeWeights, precomputedDeltaDiff: diff } : {}),
		// the import graph is built at head (new files link too); a full-repo parse costs ~30s on a monorepo
		graph: () => graphFor(co.mirror, at.headSha, at.repo, i.atlasDir),
		...(semanticGroup ? { semanticGroup: (concerns) => semanticGroup(co.worktree, concerns) } : {}),
		...(i.planSettings ? { settings: i.planSettings } : {}),
	});
	return {
		repo: at.repo,
		worktree: co.worktree,
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		headSha: at.headSha,
		baseSha: at.baseSha,
		changedPaths,
		deltaPaths: [...new Set([...deltaPaths, ...carried])],
		...(carried.length ? { carriedPaths: carried } : {}),
		...(revertedPaths.length ? { revertedPaths } : {}),
		deltaFrom,
		incremental,
		diff,
		base,
		plan,
		...(at.stackedOn ? { stackedOn: at.stackedOn } : {}),
		defaultSha: configSha,
	};
}

export async function scan(
	p: Prepared,
	scanners: ScannerSettings,
	scratch: string,
	signal?: AbortSignal,
): Promise<ScanResult[]> {
	const list = scannersFor({ ...scanners, enabled: p.base.config.scanners });
	toolDir(scratch);
	return runScanners(
		list,
		{
			mirror: p.mirror,
			worktree: p.worktree,
			headSha: p.headSha,
			baseSha: p.baseSha,
			mergeBase: p.mergeBase,
			changedPaths: p.changedPaths.filter((f) => !matchesAny(f, p.base.config.exclude)),
			baseFiles: p.base.scannerFiles,
			bin: binResolver(scanners.toolsDir),
			...(signal ? { signal } : {}),
		},
		scratch,
	);
}

export type AiOutcome = {
	status: "done" | "skipped" | "failed" | "disabled";
	detail?: string;
	findings: Finding[];
	reviewers: number;
	tokens: number;
	usd: number;
	models: string[];
	fallbackUsed: boolean;
	ranOrigins: string[];
};

export { runChecks };
export const scratchFor = (worktree: string, phase: string) =>
	join(worktree, "..", `${worktree.split("/").pop()}.scratch`, phase);
