import { createHash } from "node:crypto";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export type VerifyStatus = "confirmed" | "refuted" | "unverified";
export type FindingPlacement = "inline" | "summary" | "merged";
export type FindingReach = "normal" | "specific" | "unusual";
export type FindingImpact = "security" | "data_loss" | "broken" | "degraded" | "cosmetic";

/** Typed metadata carried alongside findings across scanners, funnel stages, and presentation. */
export type FindingMeta = {
	readonly fpTitle?: string;
	readonly verify?: VerifyStatus;
	readonly reach?: FindingReach;
	readonly impact?: FindingImpact;
	readonly refutation?: string;
	readonly duplicateOf?: string;
	readonly trigger?: string;
	readonly unanswered?: boolean;
	readonly refutedAt?: string;
	readonly verifierTitle?: boolean;
	readonly quote?: string;
	readonly alsoFoundBy?: string;
	readonly agreedBy?: readonly string[];
	readonly area?: string;
	readonly areaId?: number;
	readonly placement?: FindingPlacement;
	readonly mergedInto?: string;
	/** Distinct `path:line` sites collapsed into this keeper by consolidation (repeated defect pattern). */
	readonly alsoAffected?: readonly string[];
	readonly rank?: number;
	/** Wanted inline by the consolidator, kept off the PR only by the repo's `maxInline` cap (still a fix). */
	readonly capped?: boolean;
	readonly preexisting?: boolean;
	readonly blocking?: boolean;
	readonly confidence?: string | null;
	readonly commit?: string;
	readonly ids?: readonly string[];
	readonly aliases?: readonly string[];
	readonly cvss?: number | null;
	readonly severityKnown?: boolean;
	readonly malicious?: boolean;
	readonly ecosystem?: string;
	readonly ocrSeverity?: string | null;
};

/** Where a finding came from. Deterministic origins can block; AI origins never do. */
export type Origin =
	| { readonly kind: "scanner"; readonly tool: string }
	| { readonly kind: "ai"; readonly reviewer: string }
	| { readonly kind: "check"; readonly check: string; readonly deterministic: boolean }
	| { readonly kind: "design" };

export type Finding = {
	readonly origin: Origin;
	/** Stable rule id within the origin (e.g. opengrep check_id, osv group id, check name). */
	readonly rule: string;
	readonly path: string;
	/** 1-based, new-file side unless `side` is LEFT. */
	readonly startLine: number;
	readonly endLine: number;
	readonly side?: "LEFT" | "RIGHT";
	readonly severity: Severity;
	readonly title: string;
	readonly body: string;
	readonly category?: string;
	readonly suggestion?: string;
	/** Text used for line-shift-stable fingerprinting (e.g. the matched source line, the package@version). */
	readonly anchorText?: string;
	/** Whether a policy says this finding blocks (deterministic only; computed by the scanner policy). */
	readonly blocking?: boolean;
	/** Structured metadata for funnel stages, policies, and summaries. Never contains raw secret values. */
	readonly meta?: FindingMeta;
};

export function isDeterministic(f: Finding): boolean {
	return f.origin.kind === "scanner" || (f.origin.kind === "check" && f.origin.deterministic);
}

export function originKey(o: Origin): string {
	switch (o.kind) {
		case "scanner":
			return `scanner:${o.tool}`;
		case "ai":
			return `ai:${o.reviewer}`;
		case "check":
			return `check:${o.check}`;
		case "design":
			return "design";
	}
}

/** Collapse whitespace so reformatting doesn't change identity. */
function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
/** Free text (AI titles/anchors): also case-insensitive. Deterministic anchors keep case: `eval(X)` ≠ `eval(x)`. */
function normalize(text: string): string {
	return collapse(text).toLowerCase();
}

/**
 * Fingerprint: origin + rule + path + normalized anchor text (not line numbers), so a finding keeps its identity
 * when unrelated edits shift lines. Falls back to the line number only when no anchor text is known.
 * Non-deterministic findings (AI, design, LLM-backed checks) additionally key on the normalized title, because their
 * rules are free text (an LLM check's rule is just the check name). Deterministic anchors are case-preserving, and
 * scanners give repeated identical hits distinct anchors, so each occurrence has its own identity (and waiver).
 */
export function fingerprint(f: Finding): string {
	const deterministic = isDeterministic(f);
	const canon = deterministic ? collapse : normalize;
	const anchor = f.anchorText !== undefined ? canon(f.anchorText) : `L${f.startLine}`;
	// fpTitle: the title before the Opus pass rewrote it, so a rewrite doesn't change identity
	const title = f.meta?.fpTitle ?? f.title;
	const extra = deterministic ? "" : normalize(title);
	return createHash("sha256")
		.update([originKey(f.origin), f.rule, f.path, anchor, extra].join("\u0000"))
		.digest("hex")
		.slice(0, 16);
}
