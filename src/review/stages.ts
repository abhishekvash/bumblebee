/**
 * The AI review of a prepared change, stage by stage (src/review/funnel.ts has the stages themselves):
 *
 *   stage 1, in parallel: precision reviewer, independent blind hunter, focused checks, design review;
 *   stage 2, in parallel: verifier over the claims, and (with PR history) recheck of open findings;
 *   stage 3, in parallel: consolidator, and (with PR history) branch-overview narrator;
 *
 * plus the size policy (above the ceiling only a forced review reads code), the review plan's coverage and whether
 * the AI review covered the change fully. The GitHub review task and the local CLI both run it; what only a PR has
 * (open findings to recheck, an overview to update) comes in as callbacks.
 */
import type { Context } from "@earendil-works/chord/context";
import { matchesAny } from "../config/repo-config.ts";
import { settleAll } from "../core/async.ts";
import type { Finding } from "../core/finding.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { stage1Roles } from "../harnesses/config.ts";
import { limitTask, unlimitTask } from "../models/task-limit.ts";
import { services } from "../runtime.ts";
import { astGrepBin } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { ChecksOutcome } from "./checks.ts";
import type { ConfidenceCoverage } from "./confidence.ts";
import { type Coverage, planCoverage } from "./coverage.ts";
import type { DescribeOutcome } from "./describe.ts";
import { DESIGN_VERSION, type DesignOutcome, runDesignCheck } from "./design/task.ts";
import {
	claimsFor,
	consolidateStage,
	finalizeFunnel,
	type FunnelWork,
	funnelOutcome,
	huntStage,
	precisionStage,
	prepareStage1Units,
	verifyStage,
} from "./funnel.ts";
import type { HuntOutcome } from "./hunt.ts";
import { type AiOutcome, type Prepared, runChecks, scratchFor } from "./pipeline.ts";
import type { PrecisionOutcome } from "./precision.ts";
import { inStage, progressCached, type StageName } from "./progress.ts";
import type { RecheckOutcome } from "./recheck.ts";

export type SizeKind = "normal" | "large" | "refused" | "forced";

/** Runs a stage once per review: a rerun (restart, a phase rerun after a wait) gets its stored output back when `accept` approves it. */
export type StageMemo = <T>(name: string, run: () => Promise<T>, accept?: (cached: T) => boolean) => Promise<T>;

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
	/** A writer forced the review: above the size ceiling it still reads code (one active slot per pool). */
	forced: boolean;
	memo: StageMemo;
	/** PR history: recheck the PR's open findings, given stage 1's findings. */
	recheck?: (stage1: readonly Finding[]) => Promise<RecheckOutcome>;
	/** PR history: update the branch overview, given the funnel's findings and the hunter's unit summaries. */
	describe?: (pool: readonly Finding[], hunted: HuntOutcome | null) => Promise<DescribeOutcome>;
};

export type StagesOutcome = {
	ai: AiOutcome;
	checks: ChecksOutcome;
	design: DesignOutcome;
	precision: PrecisionOutcome | null;
	hunted: HuntOutcome | null;
	funnel: FunnelWork;
	recheck: RecheckOutcome | null;
	describe: DescribeOutcome | null;
	coverage: Coverage;
	aiCoverage: ConfidenceCoverage;
	size: SizeKind;
};

const TOO_LARGE = "the PR is too large for an automatic review";

export async function runStages(runtime: AnyRuntime, i: StagesInput, context: Context): Promise<StagesOutcome> {
	const s = services();
	const p = i.prepared;
	const { aiOn, pr } = i;
	// each stage reports to the live progress (src/review/progress.ts); one whose stored output comes back is "cached"
	const memo = <T>(name: StageName, run: () => Promise<T>, accept?: (cached: T) => boolean): Promise<T> =>
		inStage(name, async () => {
			let ran = false;
			const out = await i.memo(
				name,
				() => {
					ran = true;
					return run();
				},
				accept,
			);
			if (!ran) progressCached();
			return out;
		});
	// the size policy: above the ceiling, no per-unit AI stage runs unless a writer forced the review; a forced review
	// takes at most one conversation per quota pool at a time, so other reviews keep a slot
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
	// Only throttle forced reviews in multi-PR server mode (`maxReviews > 1`); local CLI runs a single review and keeps full pool concurrency.
	if (aiOn && tooLarge && i.forced && s.settings.maxReviews > 1) limitTask(runtime.taskId);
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
		const activeStage1 = new Set(stage1Roles(s.harnesses.config));
		const runPrecision = readers && activeStage1.has("precision");
		const runHunt = readers && activeStage1.has("hunt");
		const stage1Prep = runPrecision || runHunt ? await prepareStage1Units(p) : undefined;

		const [precision, checks, design, hunted] = await settleAll([
			runPrecision
				? memo("precision", () => precisionStage(runtime, p, pr, context, stage1Prep))
				: Promise.resolve(null),
			memo("checks", () => runChecks(runtime, checksInput, context)),
			refused
				? Promise.resolve<DesignOutcome>({
						version: DESIGN_VERSION,
						status: "skipped",
						detail: TOO_LARGE,
						findings: [],
					})
				: p.base.config.checks.design === false || !aiOn
					? i.memo(
							"design",
							(): Promise<DesignOutcome> =>
								Promise.resolve({ version: DESIGN_VERSION, status: "disabled", findings: [] }),
							(cached) => cached.version === DESIGN_VERSION,
						)
					: memo(
							"design",
							() => runDesignCheck(runtime, p, pr, context),
							(cached) => cached.version === DESIGN_VERSION,
						),
			runHunt ? memo("hunt", () => huntStage(runtime, p, pr, context, stage1Prep)) : Promise.resolve(null),
		]);
		// stage 2 in parallel: the verifier for new claims, the recheck for open ledger entries
		const claims = claimsFor(i.scans, precision, checks);
		const recheck = i.recheck;
		const [verified, rechecked] = aiOn
			? await settleAll([
					memo("verify", () => verifyStage(runtime, p, pr, claims, context)),
					readers && recheck
						? memo("recheck", () =>
								recheck([...(precision?.findings ?? []), ...(checks.findings ?? []), ...(hunted?.findings ?? [])]),
							)
						: Promise.resolve(null),
				])
			: ([null, null] as const);
		const fw: FunnelWork = { verify: verified, hunt: hunted, precision };
		const nonSecurity = i.scans
			.filter((sc) => !sc.security)
			.flatMap((sc) => sc.findings)
			.filter((f) => f.meta?.preexisting !== true);
		const pool = aiOn ? finalizeFunnel([...(precision?.findings ?? []), ...checks.findings, ...nonSecurity], fw) : [];

		// stage 3 in parallel: consolidation, the branch overview
		const describe = i.describe;
		const [consolidated, described] = await settleAll([
			aiOn ? memo("consolidate", () => consolidateStage(runtime, p, pr, pool, context)) : Promise.resolve(null),
			readers && describe && p.base.config.description.enabled
				? memo("describe", () => describe(pool, hunted))
				: Promise.resolve(null),
		]);
		if (consolidated) fw.consolidate = consolidated;

		const ai: AiOutcome = refused
			? { ...funnelOutcome(null, fw), status: "skipped" as const, detail: TOO_LARGE }
			: { ...funnelOutcome(precision, fw), findings: [...(precision?.findings ?? [])] };
		for (const extra of [rechecked, described, consolidated, design]) {
			if (!extra) continue;
			ai.tokens += extra.tokens ?? 0;
		}
		ai.usd = 0;

		const stageStateOf = (enabled: boolean, outcome: PrecisionOutcome | HuntOutcome | null) =>
			!aiOn
				? ({ kind: "off", why: "AI off" } as const)
				: refused
					? ({ kind: "skipped", why: "too large" } as const)
					: !enabled
						? ({ kind: "off", why: "not configured as stage1" } as const)
						: !outcome || outcome.status === "skipped"
							? ({ kind: "skipped", why: outcome?.detail ?? "nothing to read" } as const)
							: ({ kind: "ran" } as const);

		const coverage = planCoverage({
			plan: p.plan,
			aiOn,
			refused,
			precision: {
				state: stageStateOf(runPrecision, precision),
				...(precision?.unitReads ? { reads: precision.unitReads } : {}),
			},
			hunt: {
				state: stageStateOf(runHunt, hunted),
				...(hunted?.unitReads ? { reads: hunted.unitReads } : {}),
			},
			checks: [...new Set([...Object.keys(checks.reads ?? {}), ...Object.keys(checks.scanned ?? {})])].map(
				(origin) => ({
					name: origin.replace(/^check:/, ""),
					reads: checks.reads?.[origin] ?? {},
					...(checks.matched?.[origin] ? { files: checks.matched[origin] } : {}),
					...(checks.scanned?.[origin] ? { scanned: checks.scanned[origin] } : {}),
				}),
			),
		});

		const reasons: string[] = [];
		if (!aiOn) reasons.push(i.aiOffReason ?? "AI review disabled");
		else if (refused) reasons.push(`PR exceeds automatic AI review ceiling (${p.plan.units.length} units)`);
		else {
			if (ai.status === "failed") reasons.push("AI review failed");
			for (const g of coverage.gaps) {
				reasons.push(`${g.stage} missed ${g.paths.length} file(s)`);
			}
			if (verified?.status === "failed" || verified?.status === "partial") reasons.push(`Verifier ${verified.status}`);
			if (coverage.unread.length > 0) reasons.push(`${coverage.unread.length} file(s) not read by AI`);
		}
		const aiCoverage = { full: reasons.length === 0, reasons: [...new Set(reasons)] };

		return {
			ai,
			checks,
			design,
			precision,
			hunted,
			funnel: fw,
			recheck: rechecked,
			describe: described,
			coverage,
			aiCoverage,
			size,
		};
	} finally {
		unlimitTask(runtime.taskId);
	}
}
