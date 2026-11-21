/**
 * Versioned blocking policy per scanner. The gate blocks only on deterministic findings that are NEW versus the
 * merge-base AND match their scanner's policy here. Bump POLICY_VERSION when this changes; it is printed in the
 * Check Run so reviewers can tell which policy judged a PR.
 */
import type { Finding, Severity } from "../review/finding.ts";
import type { ScanResult } from "./types.ts";

export const POLICY_VERSION = "2026-11-21.2";

export type ScannerPolicy = {
	readonly security: boolean;
	/** Decide whether one finding blocks. Unknown severities are handled explicitly per scanner. */
	readonly blocks: (f: { severity: Severity; rule: string; meta?: Record<string, unknown> }) => boolean;
	readonly description: string;
	/**
	 * Metrics, not defects: counted in the scanner table and listed in the Check Run, but never reviewed, consolidated,
	 * recorded in the ledger or commented on.
	 */
	readonly listOnly?: true;
};

/** Opengrep: only rules we curated (bundled, pinned) can block, and only at ERROR/HIGH confidence. */
export const OPENGREP_BLOCKING_RULE_PREFIX = "bumblebee.blocking.";

export const POLICIES: Record<string, ScannerPolicy> = {
	betterleaks: {
		security: true,
		blocks: () => true,
		description: "Any new secret in the PR's commit range blocks (values are redacted everywhere).",
	},
	osv: {
		security: true,
		blocks: (f) => f.meta?.malicious === true || f.severity === "critical" || f.severity === "high",
		description:
			"A NEW vulnerable dependency (not present at merge-base) blocks at CVSS ≥ 7.0 (high/critical). Unknown severity does not block but is listed; known-malicious packages (MAL-*) always block.",
	},
	opengrep: {
		security: true,
		blocks: (f) =>
			f.rule.startsWith(OPENGREP_BLOCKING_RULE_PREFIX) &&
			(f.severity === "critical" || f.severity === "high") &&
			f.meta?.confidence === "HIGH",
		description: `Only curated rules (${OPENGREP_BLOCKING_RULE_PREFIX}*) at ERROR severity and HIGH confidence block; community rules are advisory.`,
	},
	"ast-grep": {
		security: false,
		blocks: (f) => f.meta?.blocking === true,
		description: "Focused checks with a deterministic rule and `blocking: true` block.",
	},
	zizmor: { security: false, blocks: () => false, description: "Advisory (plan M4)." },
	// complexity and duplication metrics: 198 findings and no actionable row in the second self-review
	fallow: {
		security: false,
		blocks: () => false,
		description: "Advisory, listed in the Check Run only.",
		listOnly: true,
	},
	ruff: { security: false, blocks: () => false, description: "Advisory." },
	hadolint: { security: false, blocks: () => false, description: "Advisory." },
	actionlint: { security: false, blocks: () => false, description: "Advisory." },
};

export const isListOnly = (scanner: string): boolean => POLICIES[scanner]?.listOnly === true;

/** Findings of the scanners whose results enter the review (everything but list-only scanners). */
export const reviewedFindings = (scans: readonly ScanResult[]): Finding[] =>
	scans.filter((s) => !isListOnly(s.scanner)).flatMap((s) => s.findings);

/** CVSS base score → severity bucket. */
export function cvssToSeverity(score: number | undefined): Severity | undefined {
	if (score === undefined || !Number.isFinite(score) || score < 0 || score > 10) return undefined;
	if (score >= 9) return "critical";
	if (score >= 7) return "high";
	if (score >= 4) return "medium";
	if (score > 0) return "low";
	return "info";
}
