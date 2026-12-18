import type { FindingImpact, Severity } from "./finding.ts";

export type FindingStatus = "open" | "fixed" | "unknown" | "waived" | "suppressed";
export type FindingDisposition = "fix" | "worth" | "minor" | "refuted" | "merged" | "preexisting" | "design";

/** Shared finding-ledger record persisted by both the GitHub PR server (`LedgerDoc`) and local checkpoints. */
export type LedgerEntry = {
	fp: string;
	origin: string;
	rule: string;
	path: string;
	startLine: number;
	endLine: number;
	side: "LEFT" | "RIGHT";
	severity: Severity;
	title: string;
	deterministic: boolean;
	blocking: boolean;
	status: FindingStatus;
	firstSeenSha: string;
	lastSeenSha: string;
	commentId: number | null;
	threadId: string | null;
	inSummary: boolean;
	waiver: { by: string; reason: string; at: number } | null;
	suppressedBy: string | null;
	verify?: "confirmed" | "unverified";
	impact?: FindingImpact;
	disposition?: FindingDisposition;
	/** Short claim excerpt (<=600 chars, preserving `Also affected:` sites) for open-finding recheck on later pushes. */
	claim?: string;
	/** Additional repo-relative paths collapsed into this finding via pattern-level consolidation. */
	relatedPaths?: string[];
	resolvedBy?: string | null;
	recheck?: { sha: string; status: "confirmed" | "fixed" | "unverified"; note?: string };
};
