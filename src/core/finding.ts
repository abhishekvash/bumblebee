import { createHash } from "node:crypto";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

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
	/** Extra JSON for summaries (CVE ids, CVSS, links). Never contains raw secret values. */
	readonly meta?: Record<string, unknown>;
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
	const title = typeof f.meta?.fpTitle === "string" ? f.meta.fpTitle : f.title;
	const extra = deterministic ? "" : normalize(title);
	return createHash("sha256")
		.update([originKey(f.origin), f.rule, f.path, anchor, extra].join("\u0000"))
		.digest("hex")
		.slice(0, 16);
}
