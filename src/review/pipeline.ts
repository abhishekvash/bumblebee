/**
 * The review pipeline, as phase functions the durable `bb.review` task calls in order. Each phase's output is
 * checkpointed by the task (task-scoped doc), so a restart resumes at the next phase without redoing work.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { reviewerInput, reviewerInstructions } from "../agents/prompts.ts";
import { runSubagent } from "../agents/subagent.ts";
import { type BaseConfig, loadBaseConfig, matchesAny } from "../config/repo-config.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import { prDiff } from "../git/workspace.ts";
import { AnchorMap } from "../github/diff.ts";
import { services } from "../runtime.ts";
import { binResolver, runScanners, scannersFor } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import { runChecks } from "./checks.ts";
import type { Finding, Severity } from "./finding.ts";
import { batchGroups, ocrPlan } from "./ocr.ts";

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
	deltaFrom: string;
	incremental: boolean;
	diff: string;
	base: BaseConfig;
};

export type PrepareInput = {
	fullName: string;
	cloneUrl: string;
	prNumber: number;
	headSha: string;
	baseSha: string;
	baseRef: string;
	generation: number;
	lastReviewedSha: string | null;
	full: boolean;
	token?: string;
};

export async function prepare(i: PrepareInput): Promise<Prepared> {
	const { workspace } = services();
	await workspace.fetch(i.fullName, i.cloneUrl, i.token, [
		`+refs/pull/${i.prNumber}/head:refs/bb/pr/${i.prNumber}`,
		`+refs/heads/${i.baseRef}:refs/bb/base/${i.baseRef}`,
	]);
	const co = await workspace.checkout(i.fullName, `pr${i.prNumber}-g${i.generation}`, i.headSha, i.baseSha);
	const diff = await prDiff(co.mirror, co.mergeBase, i.headSha);
	const anchors = AnchorMap.fromDiff(diff);
	const changedPaths = anchors.changedPaths();
	let incremental = false;
	let deltaFrom = co.mergeBase;
	let deltaPaths = changedPaths;
	if (!i.full && i.lastReviewedSha && i.lastReviewedSha !== i.headSha) {
		const { isAncestor } = await import("../git/workspace.ts");
		if (await isAncestor(co.mirror, i.lastReviewedSha, i.headSha)) {
			const delta = AnchorMap.fromDiff(await prDiff(co.mirror, i.lastReviewedSha, i.headSha)).changedPaths();
			// fall back to full when the delta is most of the PR
			if (delta.length > 0 && delta.length <= Math.max(1, changedPaths.length * 0.5)) {
				incremental = true;
				deltaFrom = i.lastReviewedSha;
				deltaPaths = delta.filter((p) => changedPaths.includes(p));
			}
		}
	}
	const base = await loadBaseConfig(co.mirror, co.mergeBase);
	return {
		repo: i.fullName,
		worktree: co.worktree,
		mirror: co.mirror,
		mergeBase: co.mergeBase,
		headSha: i.headSha,
		baseSha: i.baseSha,
		changedPaths,
		deltaPaths,
		deltaFrom,
		incremental,
		diff,
		base,
	};
}

export async function scan(p: Prepared, scratch: string): Promise<ScanResult[]> {
	const { scanners } = services();
	const list = scannersFor({ ...scanners, enabled: p.base.config.scanners });
	mkdirSync(scratch, { recursive: true });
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
	const { config, dryRun } = services();
	mkdirSync(scratch, { recursive: true });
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
		});
	} catch (e) {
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
	const prompts: { key: string; instructions: string; input: string }[] = [];
	const queue = [...batches];
	const workers = Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, async () => {
		for (let b = queue.shift(); b; b = queue.shift()) {
			const diff = await prDiff(p.mirror, p.deltaFrom, p.headSha, b.files);
			const instructions = reviewerInstructions({
				ruleGroup: b.rule,
				reviewMd: p.base.reviewMd,
				learningsMd: p.base.learningsMd,
				background: p.base.config.background,
			});
			const input = reviewerInput({
				title: pr.title,
				body: pr.body,
				files: b.files,
				diff: diff.slice(0, 200_000),
				ledgerSlice: ledgerSliceFor(b.files, ledger),
				...(atlas ? { atlas } : {}),
				...(p.incremental
					? {
							incrementalNote: `This is an incremental review: only changes since \`${p.deltaFrom.slice(0, 7)}\` are shown. Read the files for full context.`,
						}
					: {}),
			});
			if (dryRun?.showPrompt) prompts.push({ key: b.id, instructions, input });
			results.push({
				reviewer: "batch",
				r: await runSubagent(
					runtime,
					{
						key: `ai-${b.id}`,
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
	});
	// Opus main reviewer: one whole-PR pass in parallel with the Sol batches (user decision: both run, findings merge).
	const allFiles = batches.flatMap((b) => b.files);
	const main = (async () => {
		const diff = await prDiff(p.mirror, p.deltaFrom, p.headSha, allFiles);
		const instructions = reviewerInstructions({
			ruleGroup: [...new Set(batches.map((b) => b.rule))].join("\n\n---\n\n").slice(0, 30_000),
			reviewMd: p.base.reviewMd,
			learningsMd: p.base.learningsMd,
			background: p.base.config.background,
		});
		const input = reviewerInput({
			title: pr.title,
			body: pr.body,
			files: allFiles,
			diff: diff.slice(0, 400_000),
			ledgerSlice: ledgerSliceFor(allFiles, ledger),
			...(atlas ? { atlas } : {}),
			...(p.incremental
				? { incrementalNote: `Incremental review: only changes since \`${p.deltaFrom.slice(0, 7)}\` are shown.` }
				: {}),
		});
		if (dryRun?.showPrompt) prompts.push({ key: "main", instructions, input });
		results.push({
			reviewer: "main",
			r: await runSubagent(
				runtime,
				{
					key: "ai-main",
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
	})();
	await Promise.all([...workers, main]);
	void config;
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
		ranOrigins: [...new Set(results.filter((x) => x.r.status === "done").map((x) => `ai:${x.reviewer}`))],
		...(dryRun?.showPrompt ? { prompts } : {}),
	};
}

export { runChecks };
export const scratchFor = (worktree: string, phase: string) =>
	join(worktree, "..", `${worktree.split("/").pop()}.scratch`, phase);
