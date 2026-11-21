/**
 * The review pipeline, as phase functions the durable `bb.review` task calls in order. Each phase's output is
 * checkpointed by the task (task-scoped doc), so a restart resumes at the next phase without redoing work.
 */
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { reviewerInput, reviewerInstructions } from "../agents/prompts.ts";
import { runSubagent, settleAll } from "../agents/subagent.ts";
import { type BaseConfig, loadBaseConfig, matchesAny } from "../config/repo-config.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import { git, prDiff } from "../git/workspace.ts";
import { services } from "../runtime.ts";
import { binResolver, runScanners, scannersFor } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import { toolDir } from "../tooluser.ts";
import { runChecks } from "./checks.ts";
import { splitDiff } from "./diff-budget.ts";
import type { Finding, Severity } from "./finding.ts";
import { batchGroups, ocrPlan } from "./ocr.ts";
import { redactSecrets } from "./redact.ts";

/**
 * Changed paths from Git's NUL-delimited inventory (new path for renames, old path for deletions). Unlike the patch
 * parser, it can't lose a path with spaces whose diff has no ---/+++ lines (binary or mode-only changes).
 */
async function changedPathsOf(mirror: string, from: string, to: string): Promise<string[]> {
	const out = await git(mirror, ["diff", "--no-ext-diff", "-z", "--name-status", "-M", `${from}..${to}`]);
	return namesFromNameStatusZ(out);
}
export function namesFromNameStatusZ(out: string): string[] {
	const parts = out.split("\0");
	const paths: string[] = [];
	for (let i = 0; i < parts.length - 1; ) {
		const status = parts[i++]!;
		if (!status) continue;
		// renames and copies carry two paths: old, new
		if (status.startsWith("R") || status.startsWith("C")) {
			i++;
			paths.push(parts[i++]!);
		} else paths.push(parts[i++]!);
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
	/** Review areas for big PRs and the stacking nudge (review/areas.ts). */
	areas?: import("./areas.ts").AreaPlan;
	/** Set when the PR targets a non-default branch (config was read from the default branch). */
	stackedOn?: string;
	/** Tip of the default branch, freshly fetched (the trusted config commit). Absent in checkpoints from older versions. */
	defaultSha?: string;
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
	token?: string;
};

export async function prepare(i: PrepareInput): Promise<Prepared> {
	const { workspace } = services();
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
			throw new Error(redactSecrets(e instanceof Error ? e.message : String(e)));
		});
	const co = await workspace.checkout(i.fullName, `pr${i.prNumber}-g${i.generation}`, i.headSha, i.baseSha);
	const diff = await prDiff(co.mirror, co.mergeBase, i.headSha);
	const changedPaths = await changedPathsOf(co.mirror, co.mergeBase, i.headSha);
	let incremental = false;
	let deltaFrom = co.mergeBase;
	let deltaPaths = changedPaths;
	let revertedPaths: string[] = [];
	if (!i.full && i.lastReviewedSha && i.lastReviewedSha !== i.headSha) {
		const { isAncestor } = await import("../git/workspace.ts");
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
	const { fileWeights, generatedByHeader, planAreas } = await import("./areas.ts");
	const weights = await fileWeights(co.mirror, deltaFrom, i.headSha).catch(() => []);
	const deltaSet = new Set(deltaPaths);
	const generated = await generatedByHeader(co.mirror, i.headSha, weights).catch(() => new Set<string>());
	// the import graph only matters when the PR is big enough to split (a full-repo parse costs ~30s on a monorepo)
	const logic = weights.filter((w) => deltaSet.has(w.path) && !generated.has(w.path)).reduce((s, w) => s + w.weight, 0);
	const graph =
		logic > Number(process.env.BB_AREA_LINES ?? 1500)
			? await (await import("../atlas/context.ts")).graphFor(co.mirror, i.headSha, i.fullName).catch(() => undefined)
			: undefined;
	const edges = new Map<string, string[]>();
	for (const [f, deps] of Object.entries(graph?.imports ?? {}))
		if (deltaSet.has(f))
			edges.set(
				f,
				deps.filter((d) => deltaSet.has(d)),
			);
	const areas = planAreas(
		weights.filter((w) => deltaSet.has(w.path)),
		edges,
		{ exclude: (p) => generated.has(p) || matchesAny(p, base.config.exclude) },
	);
	return {
		repo: i.fullName,
		worktree: co.worktree,
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		headSha: i.headSha,
		baseSha: i.baseSha,
		changedPaths,
		deltaPaths,
		...(revertedPaths.length ? { revertedPaths } : {}),
		deltaFrom,
		incremental,
		diff,
		base,
		areas,
		...(stacked ? { stackedOn: i.baseRef } : {}),
		defaultSha: configSha,
	};
}

export async function scan(p: Prepared, scratch: string, signal?: AbortSignal): Promise<ScanResult[]> {
	const { scanners } = services();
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
	prompts?: { key: string; instructions: string; input: string }[];
};

function ledgerSliceFor(files: readonly string[], ledger: Readonly<Record<string, LedgerEntry>>): string {
	const set = new Set(files);
	return Object.values(ledger)
		.filter((e) => set.has(e.path) && (e.status === "open" || e.status === "suppressed"))
		.map((e) => `- ${e.path}:${e.startLine} [${e.status}] ${e.title}`)
		.join("\n");
}

/** AI general review: OCR plan → batches → one subagent per batch (bounded parallelism). */
export async function aiReview(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
	p: Prepared,
	pr: { title: string; body: string; aiEnabled: boolean },
	ledger: Readonly<Record<string, LedgerEntry>>,
	scratch: string,
	context: Context,
): Promise<AiOutcome> {
	const empty = { findings: [], reviewers: 0, tokens: 0, usd: 0, models: [], fallbackUsed: false, ranOrigins: [] };
	if (!pr.aiEnabled || !p.base.config.ai) return { status: "disabled", ...empty };
	toolDir(scratch);
	let plan: Awaited<ReturnType<typeof ocrPlan>>;
	try {
		plan = await ocrPlan({
			bin: "ocr",
			worktree: p.worktree,
			from: p.deltaFrom,
			to: p.headSha,
			baseRuleJson: p.base.ocrRuleJson,
			exclude: p.base.config.exclude,
			scratch,
			signal: runtime.signal,
		});
	} catch (e) {
		if (runtime.signal?.aborted) throw e;
		return { status: "failed", detail: (e as Error).message, ...empty };
	}
	const batches = batchGroups(plan.groups, 8);
	const { atlasContext } = await import("../atlas/context.ts");
	const atlas = await atlasContext(
		runtime,
		{ repo: p.repo, mirror: p.mirror, baseSha: p.mergeBase, changed: p.changedPaths },
		context,
	).catch(() => "");
	if (batches.length === 0) return { status: "skipped", detail: "no reviewable files", ...empty };
	const MAX_PARALLEL = 4;
	const results: { reviewer: string; r: Awaited<ReturnType<typeof runSubagent>> }[] = [];
	const queue = [...batches];
	const workers = Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, async () => {
		for (let b = queue.shift(); b; b = queue.shift()) {
			// every changed line is read: a batch whose diff doesn't fit one prompt runs in several parts
			const parts = splitDiff(await prDiff(p.mirror, p.deltaFrom, p.headSha, b.files), 200_000);
			const instructions = reviewerInstructions({
				ruleGroup: b.rule,
				reviewMd: p.base.reviewMd,
				learningsMd: p.base.learningsMd,
				background: p.base.config.background,
			});
			for (const [k, part] of parts.entries()) {
				const own = part.paths.filter((f) => b.files.includes(f));
				const files = own.length ? own : b.files;
				const input = reviewerInput({
					title: pr.title,
					body: pr.body,
					files,
					diff: part.text,
					ledgerSlice: ledgerSliceFor(files, ledger),
					...(atlas ? { atlas } : {}),
					...(p.incremental
						? {
								incrementalNote: `This is an incremental review: only changes since \`${p.deltaFrom.slice(0, 7)}\` are shown. Read the files for full context.`,
							}
						: {}),
				});
				results.push({
					reviewer: "batch",
					r: await runSubagent(
						runtime,
						{
							key: k === 0 ? `ai-${b.id}` : `ai-${b.id}-p${k}`,
							tier: "batch",
							instructions,
							input,
							worktree: p.worktree,
							allowedPaths: new Set(b.files),
						},
						context,
					),
				});
			}
		}
	});
	// Opus main reviewer: one whole-PR pass in parallel with the Sol batches (user decision: both run, findings merge).
	const allFiles = batches.flatMap((b) => b.files);
	const main = (async () => {
		const parts = splitDiff(await prDiff(p.mirror, p.deltaFrom, p.headSha, allFiles), 400_000);
		const instructions = reviewerInstructions({
			ruleGroup: [...new Set(batches.map((b) => b.rule))].join("\n\n---\n\n").slice(0, 30_000),
			reviewMd: p.base.reviewMd,
			learningsMd: p.base.learningsMd,
			background: p.base.config.background,
		});
		// a whole-PR diff larger than one prompt: one main pass per part (every line read)
		await settleAll(
			parts.map(async (part, k) => {
				const input = reviewerInput({
					title: pr.title,
					body: pr.body,
					files: allFiles,
					diff:
						parts.length > 1
							? `[This pull request's diff is split into ${parts.length} parts reviewed separately; this is part ${k + 1}. Review all of it.]\n${part.text}`
							: part.text,
					ledgerSlice: ledgerSliceFor(allFiles, ledger),
					...(atlas ? { atlas } : {}),
					...(p.incremental
						? { incrementalNote: `Incremental review: only changes since \`${p.deltaFrom.slice(0, 7)}\` are shown.` }
						: {}),
				});
				results.push({
					reviewer: "main",
					r: await runSubagent(
						runtime,
						{
							key: k === 0 ? "ai-main" : `ai-main-p${k}`,
							tier: "main",
							instructions,
							input,
							worktree: p.worktree,
							allowedPaths: new Set(allFiles),
							maxTurns: 60,
						},
						context,
					),
				});
			}),
		);
	})();
	await settleAll([...workers, main]);
	const findings: Finding[] = [];
	let tokens = 0;
	let usd = 0;
	const models = new Set<string>();
	let fallbackUsed = false;
	const failures: string[] = [];
	for (const { reviewer, r } of results) {
		if (r.status !== "done") {
			failures.push(`${reviewer}: ${r.detail}`);
			continue;
		}
		tokens += r.usage.tokens;
		usd += r.usage.usd;
		models.add(`${r.model.provider}/${r.model.modelId}`);
		fallbackUsed ||= r.fallback;
		for (const f of r.findings) {
			findings.push({
				origin: { kind: "ai", reviewer },
				rule: f.category || "general",
				path: f.path,
				startLine: f.startLine,
				endLine: f.endLine,
				severity: f.severity as Severity,
				category: f.category,
				title: f.title,
				body: f.body,
				...(f.suggestion ? { suggestion: f.suggestion } : {}),
				blocking: false,
				meta: { confidence: f.confidence ?? null },
			});
		}
	}
	const ok = results.filter((x) => x.r.status === "done").length;
	const status = ok === 0 ? "failed" : "done";
	return {
		status,
		...(failures.length
			? {
					detail: `${failures.length}/${results.length} reviewer(s) failed: ${[...new Set(failures)].join("; ").slice(0, 400)}`,
				}
			: {}),
		findings,
		reviewers: ok,
		tokens,
		usd,
		models: [...models],
		fallbackUsed,
		// a reviewer re-reviewed the delta only if every one of its parts finished: a failed part's files weren't read, so
		// their open findings must not turn "possibly fixed"
		ranOrigins: [...new Set(results.map((x) => x.reviewer))]
			.filter((rv) => results.every((x) => x.reviewer !== rv || x.r.status === "done"))
			.map((rv) => `ai:${rv}`),
	};
}

export { runChecks };
export const scratchFor = (worktree: string, phase: string) =>
	join(worktree, "..", `${worktree.split("/").pop()}.scratch`, phase);
