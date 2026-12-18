/**
 * The review's verdict, from the stages' outputs: the merge gate, the findings as people see them (funnel applied,
 * deduped, placed inline or in the summary), the findings ledger, Merge Confidence and the human-review triggers.
 * The GitHub publish phase and the local CLI both get it from here, so they can't score the same review differently.
 *
 *   const a = assess(input);        // gate + placed findings (what to post)
 *   const v = await a.settle(pub);  // ledger + confidence, given what was posted (GitHub)
 *   const v = await a.settle();     // nothing is posted (local): each would-be inline finding counts as shown
 *
 * Two steps because the GitHub path posts the inline comments between them (their ids go into the ledger).
 */
import { fingerprint, type Finding } from "../core/finding.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import { AnchorMap } from "../github/diff.ts";
import type { ScanResult } from "../scanners/types.ts";
import { type Aggregated, aggregate } from "./aggregate.ts";
import type { ChecksOutcome } from "./checks.ts";
import { parseCodeowners } from "./codeowners.ts";
import {
	type ConfidenceCoverage,
	type ConfidenceResult,
	deterministicHumanReview,
	type HumanReviewTrigger,
	scoreConfidence,
} from "./confidence.ts";
import type { Coverage } from "./coverage.ts";
import type { DesignOutcome } from "./design/task.ts";
import { finalizeFunnel, type FunnelWork, funnelSummary } from "./funnel.ts";
import { computeGate, type GateResult } from "./gate.ts";
import { reconcileLedger, type ResolveTarget, type ThreadState } from "./ledger.ts";
import type { AiOutcome, Prepared } from "./pipeline.ts";
import type { RecheckOutcome } from "./recheck.ts";
import type { FunnelSummary } from "./render.ts";
import type { PathTopic } from "./topics.ts";

export type AssessInput = {
	prepared: Prepared;
	scans: readonly ScanResult[];
	ai: AiOutcome | null;
	checks: ChecksOutcome | null;
	design: DesignOutcome | null;
	funnel: FunnelWork | null;
	coverage?: Coverage;
	recheck?: RecheckOutcome | null;
	/** Whether the AI review covered the PR fully (caps Merge Confidence when not). */
	aiCoverage: ConfidenceCoverage;
	/** What each changed file is about (the hunter's topics), for the code-owner lines; default: this run's hunter's. */
	topics?: readonly PathTopic[];
	/** The PR's findings ledger before this run (empty for a local review). */
	ledger: Readonly<Record<string, LedgerEntry>>;
};

/** What the GitHub path published: comment ids, rejected anchors, live threads and who may clear findings. */
export type Published = {
	posted: ReadonlyMap<string, number>;
	rejectedFps: ReadonlySet<string>;
	threadByComment: ReadonlyMap<number, ThreadState>;
	botLogin: string;
	/** Logins with write access among those who resolved or suppressed something (needs the updated ledger). */
	writers: (nextLedger: Readonly<Record<string, LedgerEntry>>) => Promise<ReadonlySet<string>>;
};

export type Verdict = {
	nextLedger: Record<string, LedgerEntry>;
	fixedNow: LedgerEntry[];
	possiblyFixed: LedgerEntry[];
	resolveTargets: ResolveTarget[];
	fixedNoteTargets: ResolveTarget[];
	writerLogins: ReadonlySet<string>;
	confidence: ConfidenceResult;
	humanTriggers: HumanReviewTrigger[];
	/** The funnel's summary lists (null when no funnel ran). */
	funnel: FunnelSummary | null;
};

export type Assessment = {
	gate: GateResult;
	/** Every finding of the run with the funnel applied (verifier rewrites, hunter merge, consolidation). */
	findings: Finding[];
	agg: Aggregated;
	settle(published?: Published): Promise<Verdict>;
};

export function assess(i: AssessInput): Assessment {
	const p = i.prepared;
	// 1. gate: complete scanner results, before any presentation filtering
	const gate = computeGate(i.scans, i.ledger, {
		checkFindings: i.checks?.findings ?? [],
		failedChecks: i.checks?.failedBlocking ?? [],
	});
	// 2. presentation
	const findings = finalizeFunnel(
		[
			...i.scans.flatMap((x) => x.findings),
			...(i.ai?.findings ?? []),
			...(i.checks?.findings ?? []),
			...(i.design?.findings ?? []),
		],
		i.funnel,
	);
	const recheckVerdicts = i.recheck?.verdicts;
	const agg = aggregate({
		findings,
		anchors: AnchorMap.fromDiff(p.diff),
		ledger: i.ledger,
		minSeverity: p.base.config.minSeverity,
		completedScanners: new Set(i.scans.filter((x) => x.completion === "ok").map((x) => x.scanner)),
		scannerCoverage: new Map(i.scans.filter((x) => x.covered).map((x) => [x.scanner, new Set(x.covered)] as const)),
		deltaPaths: new Set(p.deltaPaths),
		prPaths: new Set(p.changedPaths),
		checkCoverage: new Map(Object.entries(i.checks?.coverage ?? {}).map(([k, v]) => [k, new Set(v)] as const)),
		reranOrigins: new Set([...(i.ai?.ranOrigins ?? []), ...(i.checks?.ranOrigins ?? [])]),
		...(i.coverage ? { reread: i.coverage.reread } : {}),
		...(recheckVerdicts ? { recheckVerdicts } : {}),
	});

	const settle = async (pub?: Published): Promise<Verdict> => {
		// nothing published: each inline group stands for the comment it would have been, so findings count the same
		// as on GitHub (a finding the ledger thinks nobody saw drops out of Merge Confidence)
		const posted = pub?.posted ?? shownInline(agg);
		const threadByComment = pub?.threadByComment ?? new Map<number, ThreadState>();
		const r = reconcileLedger({
			ledger: i.ledger,
			agg,
			headSha: p.headSha,
			posted,
			rejectedFps: pub?.rejectedFps ?? new Set(),
			threadByComment,
			botLogin: pub?.botLogin ?? "",
			reviewedPaths: new Set(p.deltaPaths),
			prPaths: new Set(p.changedPaths),
			...(recheckVerdicts ? { recheckVerdicts } : {}),
		});
		const writerLogins = pub ? await pub.writers(r.nextLedger) : new Set<string>();
		const confidence = scoreConfidence({
			headSha: p.headSha,
			gate,
			entries: Object.values(r.nextLedger),
			threadByComment,
			writerLogins,
			coverage: i.aiCoverage,
			seenThisRun: new Set(agg.all.map((p) => p.fp)),
		});
		const humanTriggers = deterministicHumanReview({
			changedPaths: p.changedPaths,
			coverage: i.aiCoverage,
			humanPaths: p.base.config.description.humanPaths,
			respectCodeowners: p.base.config.description.respectCodeowners,
			codeownerRules: p.base.codeowners ? parseCodeowners(p.base.codeowners) : [],
			topics: i.topics ?? i.funnel?.hunt?.topics ?? [],
		});
		const shownInLists = findings.filter((f) => {
			const st = i.ledger[fingerprint(f)]?.status;
			return st !== "suppressed" && st !== "waived";
		});
		// a finding with an inline comment (or a would-be-inline one) is in "Fix before merge" already, even when this
		// run placed it in the summary: never list it twice
		// …and a finding Merge Confidence counts is listed under "Fix before merge" too (an unverified high, say)
		const fixListed = new Set([
			...Object.values(r.nextLedger)
				.filter((e) => e.status === "open" && (e.commentId !== null || e.inSummary))
				.map((e) => e.fp),
			...confidence.counted.filter((c) => c.weight > 0).map((c) => c.fp),
		]);
		const funnel = i.funnel ? funnelSummary(shownInLists, i.funnel, p.base.config.minSeverity, fixListed) : null;
		return { ...r, writerLogins, confidence, humanTriggers, funnel };
	};

	return { gate, findings, agg, settle };
}

/** Stand-in comment ids (negative: never a real GitHub id) for the inline groups of a review nothing was posted for. */
function shownInline(agg: Aggregated): Map<string, number> {
	const ids = new Map<string, number>();
	agg.inline.forEach((g, k) => {
		for (const m of g.members) ids.set(m.fp, -(k + 1));
	});
	return ids;
}
