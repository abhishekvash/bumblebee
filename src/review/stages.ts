/**
 * The AI review of a prepared change, stage by stage (src/review/funnel.ts has the stages themselves):
 *
 *   stage 1, in parallel: native OCR (Sol), focused checks, design review, the blind Opus hunter;
 *   stage 2, in parallel: the Opus verifier over the claims, and (with PR history) the recheck of open findings;
 *   stage 3, in parallel: the Opus consolidator, and (with PR history) the branch-overview narrator;
 *
 * plus the size policy (above the ceiling only a forced review reads code), the review plan's coverage and whether
 * the AI review covered the change fully. The GitHub review task and the local CLI both run it; what only a PR has
 * (open findings to recheck, an overview to update) comes in as callbacks.
 */
import type { Context } from "@earendil-works/chord/context";
import { settleAll } from "../agents/subagent.ts";
import { matchesAny } from "../config/repo-config.ts";
import type { Finding } from "../core/finding.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { limitTask, unlimitTask } from "../models/task-limit.ts";
import { services } from "../runtime.ts";
import { astGrepBin } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { ChecksOutcome } from "./checks.ts";
import type { ConfidenceCoverage } from "./confidence.ts";
import { type Coverage, planCoverage } from "./coverage.ts";
import type { DescribeOutcome } from "./describe.ts";
import { type DesignOutcome, runDesignCheck } from "./design/task.ts";
import {
	claimsFor,
	consolidateStage,
	finalizeFunnel,
	type FunnelWork,
	funnelOutcome,
	huntStage,
	ocrStage,
	verifyStage,
} from "./funnel.ts";
import type { HuntOutcome } from "./hunt.ts";
import type { OcrPreview } from "./ocr-review.ts";
import { type AiOutcome, type Prepared, runChecks, scratchFor } from "./pipeline.ts";
import { inStage, progressCached, type StageName } from "./progress.ts";
import type { RecheckOutcome } from "./recheck.ts";

export type SizeKind = "normal" | "large" | "refused" | "forced";

/** Runs a stage once per review: a rerun (restart, a phase rerun after a wait) gets its stored output back. */
export type StageMemo = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/** Whether a stage's output may be stored: a failed outcome is not, so a rerun tries it again. */
export function storableStage(out: unknown): boolean {
	return (
		out !== undefined && !(typeof out === "object" && out !== null && (out as { status?: unknown }).status === "failed")
	);
}

export type StagesInput = {
	prepared: Prepared;
	scans: readonly ScanResult[];
	/** Title and body as the author wrote them (never Bumblebee's own description block). */
	pr: { title: string; body: string };
	/** Whether the AI review runs at all. */
	aiOn: boolean;
	/** Why it doesn't, for the coverage note (e.g. "AI review skipped for bot PR"). */
	aiOffReason?: string;
	/** A writer forced the review: above the size ceiling it still reads code (one Opus, one Sol at a time). */
	forced: boolean;
	memo: StageMemo;
	/** The review's last try: take OCR's partial result instead of stopping for its usage limit again. */
	acceptPartialOcr?: boolean;
	/** PR history: recheck the PR's open findings, given stage 1's findings. */
	recheck?: (stage1: readonly Finding[]) => Promise<RecheckOutcome>;
	/** PR history: update the branch overview, given the funnel's findings and the hunter's unit summaries. */
	describe?: (pool: readonly Finding[], hunted: HuntOutcome | null) => Promise<DescribeOutcome>;
};

export type StagesOutcome = {
	ai: AiOutcome;
	checks: ChecksOutcome;
	design: DesignOutcome;
	hunted: HuntOutcome | null;
	funnel: FunnelWork;
	recheck: RecheckOutcome | null;
	describe: DescribeOutcome | null;
	coverage: Coverage;
	aiCoverage: ConfidenceCoverage;
	size: SizeKind;
	/** Which changed files OCR reads, and why it leaves the rest out (when its preview ran). */
	ocrPreview?: OcrPreview;
};

const TOO_LARGE = "the PR is too large for an automatic review";

export async function runStages(runtime: AnyRuntime, i: StagesInput, context: Context): Promise<StagesOutcome> {
	const s = services();
	const p = i.prepared;
	const { aiOn, pr } = i;
	// each stage reports to the live progress (src/review/progress.ts); one whose stored output comes back is "cached"
	const memo = <T>(name: StageName, run: () => Promise<T>): Promise<T> =>
		inStage(name, async () => {
			let ran = false;
			const out = await i.memo(name, () => {
				ran = true;
				return run();
			});
			if (!ran) progressCached();
			return out;
		});
	// the size policy (plan §3.8): above the ceiling, no per-unit AI stage runs unless a writer forced the review; a
	// forced review takes at most one Opus and one Sol conversation at a time, so other reviews keep a slot
	const tooLarge = p.plan.size === "tooLarge";
	// the refusal (and its headline) only applies when AI would run: with AI off, forcing changes nothing
	const refused = aiOn && tooLarge && !i.forced;
	// with AI off the size policy is moot: no size line at all
	const size: SizeKind = !aiOn
		? "normal"
		: refused
			? "refused"
			: tooLarge
				? "forced"
				: p.plan.size === "large"
					? "large"
					: "normal";
	if (aiOn && tooLarge && i.forced) limitTask(runtime.taskId);
	try {
		const checksInput = {
			checks: p.base.checks,
			worktree: p.worktree,
			mirror: p.mirror,
			from: p.deltaFrom,
			head: p.headSha,
			// repo `exclude` applies to every check, not only blocking ones
			deltaPaths: p.deltaPaths.filter((f) => !matchesAny(f, p.base.config.exclude)),
			title: pr.title,
			body: pr.body,
			scratch: scratchFor(p.worktree, "checks"),
			plan: p.plan,
			parallel: s.config.pipeline.checkParallel,
			astGrepBin: astGrepBin(s.scanners.toolsDir),
			aiEnabled: aiOn,
			...(refused ? { aiSkip: TOO_LARGE } : {}),
			// blocking checks look at the whole PR (not just the delta) and compare against the merge base
			prPaths: p.changedPaths.filter((f) => !matchesAny(f, p.base.config.exclude)),
			mergeBase: p.mergeBase,
			signal: runtime.signal,
		};
		// stage 1 in parallel; scanners already ran
		const readers = aiOn && !refused;
		const [ocr, checks, design, hunted] = await settleAll([
			readers
				? inStage("ocr", () => ocrStage(runtime, p, context, i.acceptPartialOcr ? { acceptPartial: true } : {}))
				: Promise.resolve(null),
			memo("checks", () => runChecks(runtime, checksInput, context)),
			refused
				? Promise.resolve<DesignOutcome>({ status: "skipped", detail: TOO_LARGE, findings: [] })
				: p.base.config.checks.design === false || !aiOn
					? i.memo("design", (): Promise<DesignOutcome> => Promise.resolve({ status: "disabled", findings: [] }))
					: memo("design", () => runDesignCheck(runtime, p, context)),
			readers ? memo("hunt", () => huntStage(runtime, p, pr, context)) : Promise.resolve(null),
		]);
		// stage 2 in parallel: the verifier for new claims, the recheck for open ledger entries
		const claims = claimsFor(i.scans, ocr, checks);
		const recheck = i.recheck;
		const [verified, rechecked] = aiOn
			? await settleAll([
					memo("verify", () => verifyStage(runtime, p, pr, claims, context)),
					readers && recheck
						? memo("recheck", () =>
								recheck([...(ocr?.findings ?? []), ...(checks.findings ?? []), ...(hunted?.findings ?? [])]),
							)
						: Promise.resolve(null),
				])
			: ([null, null] as const);
		const fw: FunnelWork = { verify: verified, hunt: hunted };
		const nonSecurity = i.scans
			.filter((sc) => !sc.security)
			.flatMap((sc) => sc.findings)
			.filter((f) => f.meta?.preexisting !== true);
		const pool = aiOn
			? finalizeFunnel([...(ocr?.findings ?? []), ...checks.findings, ...design.findings, ...nonSecurity], fw)
			: [];

		// stage 3 in parallel: consolidation, the branch overview
		const describe = i.describe;
		const [consolidated, described] = await settleAll([
			aiOn ? memo("consolidate", () => consolidateStage(runtime, p, pr, pool, context)) : Promise.resolve(null),
			readers && describe && p.base.config.description.enabled
				? memo("describe", () => describe(pool, hunted))
				: Promise.resolve(null),
		]);
		if (consolidated) fw.consolidate = consolidated;

		const ocrModelId = s.roles.ocr.chain[0]?.modelId;
		const ai: AiOutcome = refused
			? { ...funnelOutcome(null, fw, ocrModelId), status: "skipped" as const, detail: TOO_LARGE }
			: { ...funnelOutcome(ocr, fw, ocrModelId), findings: [...(ocr?.findings ?? [])] };
		// every model stage that ran, so the review's cost line is its whole bill (OCR's dollars are in funnelOutcome)
		for (const extra of [rechecked, described, consolidated, design]) {
			if (!extra) continue;
			ai.tokens += extra.tokens ?? 0;
			ai.usd += extra.usd ?? 0;
		}

		const coverage = planCoverage({
			plan: p.plan,
			aiOn,
			refused,
			hunt: {
				state: !aiOn
					? { kind: "off", why: "AI off" }
					: refused
						? { kind: "skipped", why: "too large" }
						: !hunted || hunted.status === "skipped"
							? { kind: "skipped", why: hunted?.detail ?? "nothing to read" }
							: { kind: "ran" },
				...(hunted?.unitReads ? { reads: hunted.unitReads } : {}),
			},
			design: {
				state:
					design.status === "disabled"
						? { kind: "off", why: design.detail ?? "disabled" }
						: design.status === "skipped"
							? { kind: "skipped", why: design.detail ?? "skipped" }
							: design.status === "failed" && !design.unitReads
								? { kind: "failed", why: design.detail ?? "failed" }
								: { kind: "ran" },
				...(design.unitReads ? { reads: design.unitReads } : {}),
			},
			checks: [...new Set([...Object.keys(checks.reads ?? {}), ...Object.keys(checks.scanned ?? {})])].map(
				(origin) => ({
					name: origin.replace(/^check:/, ""),
					reads: checks.reads?.[origin] ?? {},
					...(checks.matched?.[origin] ? { files: checks.matched[origin] } : {}),
					...(checks.scanned?.[origin] ? { scanned: checks.scanned[origin] } : {}),
				}),
			),
			ocr,
		});

		const reasons: string[] = [];
		if (!aiOn) reasons.push(i.aiOffReason ?? "AI review disabled");
		else if (refused) reasons.push(`PR exceeds automatic AI review ceiling (${p.plan.units.length} units)`);
		else {
			if (ai.status === "failed") reasons.push("AI review failed");
			for (const g of coverage.gaps) {
				if (g.stage === "design review") continue;
				reasons.push(`${g.stage} missed ${g.paths.length} file(s)`);
			}
			if (verified?.status === "failed" || verified?.status === "partial")
				reasons.push(`Opus verifier ${verified.status}`);
			if (coverage.unread.length > 0) reasons.push(`${coverage.unread.length} file(s) not read by AI`);
		}
		const aiCoverage = { full: reasons.length === 0, reasons: [...new Set(reasons)] };

		return {
			ai,
			checks,
			design,
			hunted,
			funnel: fw,
			recheck: rechecked,
			describe: described,
			coverage,
			aiCoverage,
			size,
			...(ocr?.preview ? { ocrPreview: ocr.preview } : {}),
		};
	} finally {
		unlimitTask(runtime.taskId);
	}
}
