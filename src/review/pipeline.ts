/**
 * The review pipeline, as phase functions the durable `bb.review` task calls in order. Each phase's output is
 * checkpointed by the task (task-scoped doc), so a restart resumes at the next phase without redoing work.
 */
import { join } from "node:path";
import { type BaseConfig, loadBaseConfig, matchesAny } from "../config/repo-config.ts";
import { errorMessage } from "../core/errors.ts";
import type { Finding } from "../core/finding.ts";
import { redactSecrets } from "../core/redact.ts";
import { git, isAncestor, prDiff, type Workspace } from "../git/workspace.ts";
import { graphFor } from "../index/imports.ts";
import { binResolver, runScanners, type ScannerSettings, scannersFor } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import { toolDir } from "../tooluser.ts";
import { fileWeights, hugeNonCode } from "./areas.ts";
import { runChecks } from "./checks.ts";
import { buildPlan, type PlanSettings, type ReviewPlan } from "./plan.ts";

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

export type PrepareInput = {
	fullName: string;
	cloneUrl: string;
	prNumber: number;
	headSha: string;
	baseSha: string;
	baseRef: string;
	/** Default branch of the repo; when the PR targets another branch (a stacked PR), config is read from here. */
	defaultBranch?: string;
	generation: number;
	lastReviewedSha: string | null;
	full: boolean;
	/** Paths no reviewer read in the last review (PrState.unreadPaths). */
	unreadPaths?: readonly string[];
	token?: string;
	workspace: Workspace;
	atlasDir: string;
	planSettings?: PlanSettings;
};

export async function prepare(i: PrepareInput): Promise<Prepared> {
	const { workspace } = i;
	const stacked = !!i.defaultBranch && i.defaultBranch !== i.baseRef;
	// config must come from a branch the PR author can't change: without the default branch that can't be checked
	if (!i.defaultBranch)
		throw new Error("the repository's default branch is unknown; can't pick a trusted config commit");
	await workspace
		.fetch(i.fullName, i.cloneUrl, i.token, [
			`+refs/pull/${i.prNumber}/head:refs/bb/pr/${i.prNumber}`,
			`+refs/heads/${i.baseRef}:refs/bb/base/${i.baseRef}`,
			...(stacked ? [`+refs/heads/${i.defaultBranch}:refs/bb/base/${i.defaultBranch}`] : []),
		])
		.catch((e: unknown) => {
			// git's error repeats its argv, which carries the auth header: never let it reach logs or task errors
			throw new Error(redactSecrets(errorMessage(e)));
		});
	const co = await workspace.checkout(i.fullName, `pr${i.prNumber}-g${i.generation}`, i.headSha, i.baseSha);
	const changedPaths = await changedPathsOf(co.mirror, co.mergeBase, i.headSha);
	let incremental = false;
	let deltaFrom = co.mergeBase;
	let deltaPaths = changedPaths;
	let revertedPaths: string[] = [];
	if (!i.full && i.lastReviewedSha && i.lastReviewedSha !== i.headSha) {
		// a merge in the range (the author merged the base branch in, "Update branch") brings upstream commits into
		// lastReviewed..head: an incremental review would review code the author didn't write. Review in full instead.
		const ancestor = await isAncestor(co.mirror, i.lastReviewedSha, i.headSha);
		const merged =
			ancestor &&
			(await git(co.mirror, ["rev-list", "--merges", "--max-count=1", `${i.lastReviewedSha}..${i.headSha}`])).trim() !==
				"";
		if (ancestor && !merged) {
			const delta = await changedPathsOf(co.mirror, i.lastReviewedSha, i.headSha);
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
	// Config (policy: checks, scanner config, exclude, ai) comes from a commit the PR author can't change in this PR:
	// the CURRENT tip of the target branch, so a check added after the PR branched applies to it too. The merge base
	// is only for diffs and baselines. For a stacked PR the target is the parent PR's branch (unmerged, same author), so
	// read config from the default branch instead. If the branch can't be resolved, fail: never fall back to a ref the
	// PR author controls.
	const policyBranch = stacked ? i.defaultBranch : i.baseRef;
	const configSha = (
		await git(co.mirror, ["rev-parse", "--verify", `refs/bb/base/${policyBranch}^{commit}`]).catch(() => {
			throw new Error(`can't resolve ${policyBranch} to read trusted config`);
		})
	).trim();
	const base = await loadBaseConfig(co.mirror, configSha);
	// the whole PR's diff (anchors for inline comments) leaves out huge generated, lock or excluded files: no reviewer
	// reads them, and a few of them could overflow git's output buffer and fail the review on size alone
	const bigNonCode = hugeNonCode(await fileWeights(co.mirror, co.mergeBase, i.headSha), (p) =>
		matchesAny(p, base.config.exclude),
	);
	const diff = await prDiff(co.mirror, co.mergeBase, i.headSha, [], bigNonCode);
	// paths no reviewer read last time are reviewed whole (from the merge base), also when this push touches them again:
	// their earlier changes were never read. A full review reads everything anyway
	const carried = incremental ? [...new Set(i.unreadPaths ?? [])].filter((p) => changedPaths.includes(p)) : [];
	const plan = await buildPlan({
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		from: deltaFrom,
		head: i.headSha,
		deltaPaths,
		carried,
		exclude: base.config.exclude,
		checks: base.checks,
		wholeDiffChars: diff.length,
		bigNonCode,
		// the import graph is built at head (new files link too); a full-repo parse costs ~30s on a monorepo
		graph: () => graphFor(co.mirror, i.headSha, i.fullName, i.atlasDir),
		...(i.planSettings ? { settings: i.planSettings } : {}),
	});
	return {
		repo: i.fullName,
		worktree: co.worktree,
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		headSha: i.headSha,
		baseSha: i.baseSha,
		changedPaths,
		deltaPaths: [...new Set([...deltaPaths, ...carried])],
		...(carried.length ? { carriedPaths: carried } : {}),
		...(revertedPaths.length ? { revertedPaths } : {}),
		deltaFrom,
		incremental,
		diff,
		base,
		plan,
		...(stacked ? { stackedOn: i.baseRef } : {}),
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
