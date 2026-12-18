/**
 * Shared local-review domain types. Leaf module so `review.ts`, `repo.ts`, `triage.ts`, `history.ts`,
 * `fix-spec.ts`, and `render.ts` stay strictly acyclic.
 */
import type { Finding } from "../core/finding.ts";
import type { ConfidenceCoverage, HumanReviewTrigger } from "../review/confidence.ts";
import type { GateResult } from "../review/gate.ts";
import type { ProgressTimings } from "../review/progress.ts";
import type { FunnelSummary } from "../review/render.ts";
import type { SizeKind } from "../review/stages.ts";

export type LocalReviewScope = "committed" | "working-tree" | "uncommitted-only";
export type LocalHistorySource = "tui" | "cli" | "agent";
export type FindingTier = "blocking" | "fix" | "worth" | "low" | "unchecked" | "refuted";

export type Problem = { level: "error" | "warn"; what: string; fix: string };

export type LocalFindingContextLine = {
	no: number;
	text: string;
	diff?: "+" | "-" | " ";
};

export type LocalFindingContext = {
	startLine: number;
	lines: LocalFindingContextLine[];
};

export type LocalFinding = {
	fp: string;
	path: string;
	line: number;
	endLine: number;
	severity: Finding["severity"];
	title: string;
	body: string;
	source: string;
	blocking: boolean;
	verified: boolean;
	/** From a deterministic tool (a scanner, an ast-grep check): there's nothing to verify. */
	deterministic?: boolean;
	suggestion?: string;
	side?: "LEFT" | "RIGHT";
	/** Funnel/verifier remark (e.g. "not verified", refutation reason). */
	note?: string;
	/** True when the finding sits in an untracked working-tree file. */
	untracked?: boolean;
	/** Captured bounded code/diff snippet around `line..endLine` at review time. */
	context?: LocalFindingContext;
};

export type LocalReport = {
	schemaVersion?: number;
	repo: string;
	repoPath?: string;
	/** Actual git branch name when reviewed (so cross-iteration matching works across `WIP` and `HEAD` scopes). */
	branch?: string;
	scope?: LocalReviewScope;
	head: { ref: string; sha: string };
	base: { ref: string; sha: string };
	mergeBase: string;
	files: number;
	plan: { units: number; lines: number; size: SizeKind; skipped: string[] };
	gate: GateResult;
	scans: { scanner: string; completion: string; security: boolean; findings: number; detail?: string }[];
	/** Full hydrated findings matching `gate.blocking` 1:1 (computed from the same raw scanner + check source). */
	blockingFindings?: LocalFinding[];
	/**
	 * "Fix before merge": exactly the findings Merge Confidence counts (blocking ones are listed under the gate), so the
	 * list and the score can't disagree.
	 */
	fix: LocalFinding[];
	/** "Worth a look" (`funnel.review`) findings placed in summary rather than inline, hydrated with full body & fp. */
	worthFindings?: LocalFinding[];
	/** Shown (inline or in the summary on a PR) but not scored: lows, which Merge Confidence never counts. */
	alsoOpen?: LocalFinding[];
	/** Hydrated extra funnel buckets (unchecked / refuted) with full body & fp for TUI inspection. */
	funnelFindings?: {
		unchecked: LocalFinding[];
		refuted: LocalFinding[];
	};
	/** Would be inline comments on a PR. */
	inline: LocalFinding[];
	/** New, visible, but not on a changed line: the summary on a PR. */
	summaryOnly: LocalFinding[];
	/** The funnel's lists (worth a look, minor, refuted…), when the AI review ran. */
	funnel: FunnelSummary | null;
	confidence: { band: number; headline: string; reason: string; counted: number };
	humanTriggers: HumanReviewTrigger[];
	aiCoverage: ConfidenceCoverage;
	ai: { status: string; detail?: string; models: string[]; tokens: number; usd: number };
	design?: { status: string; markdown?: string; detail?: string };
	/** What a stage that ran didn't read, and why (a failed design job, an OCR file it skipped…). */
	gaps: { stage: string; paths: string[]; reason: string }[];
	configErrors: string[];
	problems: Problem[];
	/** Untracked files skipped by WIP snapshot safety guards (binary, oversized, secret-named, nested repo). */
	skippedUntracked?: string[];
	/** Untracked files included in a WIP snapshot. */
	includedUntracked?: string[];
	/** Policy or config-touch warning (e.g. diff touches `.bumblebee/` or `.gitignore`). */
	policyWarning?: string;
	/** Incremental delta metadata when this run built on a prior saved review of the same branch. */
	incremental?: {
		fromReviewId: string;
		fromSha: string;
		deltaFiles: number;
		totalFiles: number;
		rechecked?: number;
		fixed?: number;
		stillOpen?: number;
	};
	/** What the run measured about itself: where the time went, and the verifier's counts. */
	measured?: {
		timings?: ProgressTimings;
		verifier?: {
			claims: number;
			chunks: number;
			failedChunks: number;
			/** Chunks run again because too few answers cited what they read. */
			reruns: number;
			/** Verdicts the evidence rules turned into "unverified" (no checked quote from a connected file). */
			invalidRefutations: number;
			invalidConfirmations: number;
		};
	};
};

export type ScanProgressEvent = {
	state: "running" | "done" | "failed";
	totalScanners?: number;
	findings?: number;
	failedScanners?: number;
};

export type LocalOutcome =
	| { kind: "done"; report: LocalReport; savedId?: string }
	/** A model is rate-limited (and `wait` was off, or the retries ran out). */
	| { kind: "unavailable"; note: string; retryAt?: number; gaveUp: boolean }
	/** Preflight found something that keeps the review from starting. */
	| { kind: "blocked"; problems: Problem[] }
	| { kind: "failed"; message: string }
	/** The base's `.bumblebee/config.yml` has `enabled: false`. */
	| { kind: "disabled" }
	| { kind: "cancelled" }
	/** The same review (repository, commits, options) is already running in another process. */
	| { kind: "running"; pid: number };
