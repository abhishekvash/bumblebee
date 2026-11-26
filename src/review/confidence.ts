/**
 * Pure deterministic Merge Confidence score (1–5) and deterministic human-review triggers.
 * Untrusted PR text never influences the score: it is derived solely from gate conclusion, ledger entries
 * (severity, verification `v`, clearance `c` with writer authority + recheck results), and review coverage.
 */
import { BUILTIN_POLICY_PATHS, matchesAny } from "../config/repo-config.ts";
import { SEVERITY_RANK } from "../core/finding.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import { type CodeownerRule, codeownersFor } from "./codeowners.ts";
import type { GateResult } from "./gate.ts";
import { type PathTopic, reviewTopics } from "./topics.ts";

export type ConfidenceBand = 1 | 2 | 3 | 4 | 5;
export type ClearanceReason =
	| "open"
	| "still_open"
	| "possibly_fixed"
	| "waived"
	| "suppressed_writer"
	| "suppressed_author"
	| "resolved_writer"
	| "resolved_author";

export type CountedFinding = {
	readonly fp: string;
	readonly title: string;
	readonly path: string;
	readonly startLine: number;
	readonly severity: "critical" | "high" | "medium";
	readonly v: 1 | 0.5;
	readonly c: 1 | 0.5 | 0;
	readonly weight: number;
	readonly clearance: ClearanceReason;
};

export type ConfidenceCoverage = {
	readonly full: boolean;
	readonly reasons: readonly string[];
};

export type ConfidenceResult = {
	readonly band: ConfidenceBand;
	readonly rawBand: ConfidenceBand;
	readonly cappedByCoverage: boolean;
	readonly coverage: ConfidenceCoverage;
	readonly headline: string;
	readonly reason: string;
	readonly raise: string;
	readonly weights: { readonly critical: number; readonly high: number; readonly medium: number };
	readonly counted: readonly CountedFinding[];
};

const originFamily = (origin: string) => (origin.startsWith("ai:") ? "ai" : origin);

/**
 * Whether a finding counts towards Merge Confidence. This is also what "Fix before merge" lists (with blocking
 * findings), so the score and the list can't disagree: lows never count, a medium counts only when it is placed to be
 * fixed (an inline comment, or would-be-inline), and a high or critical counts wherever it was placed (an unverified
 * one is listed as such).
 */
export function countsTowardMerge(e: LedgerEntry): e is LedgerEntry & { severity: "critical" | "high" | "medium" } {
	if (e.status === "fixed") return false;
	if (SEVERITY_RANK[e.severity] < SEVERITY_RANK.medium) return false;
	if (e.disposition === undefined) return e.blocking || e.commentId !== null || e.inSummary;
	if (e.disposition === "fix") return true;
	if (e.disposition === "worth") return SEVERITY_RANK[e.severity] >= SEVERITY_RANK.high;
	return false;
}

/**
 * Compute the 1–5 Merge Confidence score from current gate, ledger, threads, writer logins, and coverage.
 */
export function scoreConfidence(input: {
	headSha: string;
	gate: GateResult;
	entries: readonly LedgerEntry[];
	threadByComment: ReadonlyMap<number, { isResolved: boolean; resolvedBy?: string | null }>;
	writerLogins: ReadonlySet<string>;
	coverage: ConfidenceCoverage;
	/**
	 * Fingerprints this run reported: two of them near each other are distinct findings of one run (its duplicates were
	 * merged before the ledger). Without it, entries last seen at the same commit are taken to be one run's.
	 */
	seenThisRun?: ReadonlySet<string>;
}): ConfidenceResult {
	type Candidate = CountedFinding & { endLine: number; origin: string; deterministic: boolean; seenAt: string };
	const raw: Candidate[] = [];

	for (const e of input.entries) {
		if (!countsTowardMerge(e)) continue;
		const v: 1 | 0.5 =
			e.deterministic ||
			e.verify === "confirmed" ||
			(e.verify === undefined && (e.blocking || e.commentId !== null || e.inSummary))
				? 1
				: 0.5;

		const thread = e.commentId !== null ? input.threadByComment.get(e.commentId) : undefined;
		const isResolved = thread ? thread.isResolved : false;
		const resolver = thread?.resolvedBy ?? e.resolvedBy ?? null;
		const resolvedByWriter = isResolved && !!resolver && input.writerLogins.has(resolver);
		const suppressedByWriter = e.status === "suppressed" && !!e.suppressedBy && input.writerLogins.has(e.suppressedBy);
		const recheckedStillOpen = e.recheck?.sha === input.headSha && e.recheck.status === "confirmed";

		let c: 1 | 0.5 | 0;
		let clearance: ClearanceReason;
		if (e.status === "waived") {
			c = 0;
			clearance = "waived";
		} else if (suppressedByWriter) {
			c = 0;
			clearance = "suppressed_writer";
		} else if (resolvedByWriter) {
			// A non-author writer's thread resolution is a human call and stays final (0 weight).
			c = 0;
			clearance = "resolved_writer";
		} else if (recheckedStillOpen) {
			// Recheck confirmed the defect still exists at HEAD, overriding author/bot resolutions and unknown status.
			c = 1;
			clearance = "still_open";
		} else if (e.status === "unknown") {
			c = 0.5;
			clearance = "possibly_fixed";
		} else if (e.status === "suppressed") {
			c = 0.5;
			clearance = "suppressed_author";
		} else if (isResolved) {
			c = 0.5;
			clearance = "resolved_author";
		} else {
			c = 1;
			clearance = "open";
		}

		raw.push({
			fp: e.fp,
			title: e.title,
			path: e.path,
			startLine: e.startLine,
			endLine: e.endLine,
			origin: e.origin,
			deterministic: e.deterministic,
			seenAt: e.lastSeenSha,
			severity: e.severity,
			v,
			c,
			weight: v * c,
			clearance,
		});
	}

	// Collapse overlapping non-deterministic live entries (weight > 0, same path + origin family within ±3 lines)
	// so a reworded re-report cannot double-count the same bug, while zero-weight cleared entries never mask live bugs.
	// Two entries reported by the same run are distinct findings of that run, whatever the head is now: that run's
	// duplicates were merged before they reached the ledger, so both count, as both are listed. A rerun at the same
	// commit is a different run: its reworded re-report of an older entry still collapses into it.
	const TIER_VALUE: Record<CountedFinding["severity"], number> = { critical: 3, high: 2, medium: 1 };
	const live = raw
		.filter((x) => x.weight > 0)
		.toSorted(
			(a, b) =>
				b.weight * TIER_VALUE[b.severity] - a.weight * TIER_VALUE[a.severity] ||
				SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
				b.weight - a.weight ||
				a.path.localeCompare(b.path) ||
				a.startLine - b.startLine,
		);
	const cleared = raw
		.filter((x) => x.weight === 0)
		.toSorted(
			(a, b) =>
				SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
				a.path.localeCompare(b.path) ||
				a.startLine - b.startLine,
		);
	const sameRun = (x: Candidate, y: Candidate) =>
		input.seenThisRun ? input.seenThisRun.has(x.fp) && input.seenThisRun.has(y.fp) : x.seenAt === y.seenAt;
	const collapsedLive: Candidate[] = [];
	for (const item of live) {
		if (!item.deterministic) {
			const fam = originFamily(item.origin);
			const dup = collapsedLive.some(
				(k) =>
					!k.deterministic &&
					!sameRun(k, item) &&
					k.path === item.path &&
					originFamily(k.origin) === fam &&
					k.startLine <= item.endLine + 3 &&
					item.startLine <= k.endLine + 3,
			);
			if (dup) continue;
		}
		collapsedLive.push(item);
	}
	const collapsed: Candidate[] = [...collapsedLive, ...cleared];

	const counted: CountedFinding[] = collapsed.map(
		({ endLine: _e, origin: _o, deterministic: _d, seenAt: _s, ...rest }) => rest,
	);
	let critical = 0;
	let high = 0;
	let medium = 0;
	for (const f of counted) {
		if (f.severity === "critical") critical += f.weight;
		else if (f.severity === "high") high += f.weight;
		else medium += f.weight;
	}

	let rawBand: ConfidenceBand;
	if (input.gate.conclusion === "failure" || critical >= 2 || (critical >= 1 && high >= 2) || high >= 4) {
		rawBand = 1;
	} else if (critical >= 1 || high >= 2) {
		rawBand = 2;
	} else if (critical > 0 || high > 0) {
		rawBand = 3;
	} else if (medium > 0) {
		rawBand = 4;
	} else {
		rawBand = 5;
	}

	const cappedByCoverage = !input.coverage.full && rawBand > 3;
	const band: ConfidenceBand = !input.coverage.full ? (Math.min(rawBand, 3) as ConfidenceBand) : rawBand;

	const openInTier = (tier: "critical" | "high" | "medium") =>
		counted.filter((f) => f.severity === tier && f.weight > 0);
	const authorClearedOnly = (fs: readonly CountedFinding[]) =>
		fs.length > 0 && fs.every((f) => f.clearance === "resolved_author" || f.clearance === "suppressed_author");

	let headline: string;
	let reason: string;
	let raise: string;

	if (band === 1) {
		if (input.gate.conclusion === "failure") {
			if (input.gate.blocking.length === 0 && input.gate.incomplete.length > 0) {
				headline = "Couldn't verify (scanner incomplete)";
				reason = `${input.gate.incomplete.length} required security scanner/check did not complete.`;
				raise = "Re-run the check once scanners recover.";
			} else {
				headline = "Blocked — do not merge";
				const parts = [
					input.gate.blocking.length ? `${input.gate.blocking.length} blocking finding(s)` : "",
					input.gate.incomplete.length ? `${input.gate.incomplete.length} incomplete scanner(s)` : "",
				].filter(Boolean);
				reason = `Merge gate blocked (${parts.join(", ") || "gate failure"}).`;
				raise = "Fix blocking findings (or a maintainer waives them) and re-run.";
			}
		} else {
			headline = "Severe issues — do not merge";
			const crits = openInTier("critical").length;
			const highs = openInTier("high").length;
			reason = `${crits} critical and ${highs} high-severity open issue(s).`;
			raise = "Fix them and push; Bumblebee will recheck automatically.";
		}
	} else if (band === 2) {
		headline = "Significant bugs — do not merge yet";
		const crits = openInTier("critical");
		const highs = openInTier("high");
		reason =
			crits.length > 0
				? `${crits.length} open critical finding(s)${highs.length ? ` and ${highs.length} high(s)` : ""}.`
				: `${highs.length} open high-severity findings.`;
		raise = "Fix them and push; Bumblebee will recheck automatically.";
	} else if (band === 3) {
		if (cappedByCoverage || (!input.coverage.full && critical === 0 && high === 0)) {
			headline = "Needs human review — not fully reviewed";
			reason = input.coverage.reasons.length
				? `Not fully reviewed (${input.coverage.reasons.join("; ")}).`
				: "Not fully reviewed by AI.";
			raise = "A maintainer can run `@bumblebee review` (or `--force` if over size ceiling).";
		} else {
			headline = "Address high-severity issues before merge";
			const crits = openInTier("critical");
			const highs = openInTier("high");
			const combined = [...crits, ...highs];
			reason = crits.length
				? `${crits.length} unverified/half-cleared critical issue(s).`
				: `${highs.length} open high-severity issue(s).`;
			raise = authorClearedOnly(combined)
				? "Resolved by the author without a verified fix yet — push the fix for recheck or have a maintainer confirm."
				: "Fix them and push; Bumblebee will recheck automatically.";
		}
	} else if (band === 4) {
		headline = "Merge after fixing medium issues";
		const meds = openInTier("medium");
		reason = `${meds.length} open medium-severity finding(s).`;
		raise = authorClearedOnly(meds)
			? "Resolved by the author without a verified fix yet — push the fix for recheck or have a maintainer waive/confirm."
			: "Fix them and push — Bumblebee will recheck automatically.";
	} else {
		headline = "Ready to merge";
		reason = "No open critical, high, or medium findings and full review coverage.";
		raise = "";
	}

	return {
		band,
		rawBand,
		cappedByCoverage,
		coverage: input.coverage,
		headline,
		reason,
		raise,
		weights: { critical, high, medium },
		counted,
	};
}

export type HumanReviewTrigger = {
	readonly kind: "coverage" | "policy_path" | "human_path" | "codeowners";
	readonly label: string;
	readonly paths: readonly string[];
	readonly detail?: string;
	/** `codeowners` triggers only: the raw owners (`@user`, `@org/team`, or email) of these paths. */
	readonly owners?: readonly string[];
	/** `codeowners` triggers only: what these paths change, for a person ("About section controls", "12 images in …"). */
	readonly topics?: readonly string[];
};

/**
 * Deterministic triggers that require human eyes (coverage gaps, built-in policy paths, configurable `humanPaths`,
 * and base-branch non-catch-all `CODEOWNERS`). Returns `[]` when none match.
 */
export function deterministicHumanReview(input: {
	changedPaths: readonly string[];
	coverage: ConfidenceCoverage;
	humanPaths: readonly string[];
	respectCodeowners: boolean;
	codeownerRules: readonly CodeownerRule[];
	/** What each batch of files changes (the hunter's topics), to describe each owner's share. */
	topics?: readonly PathTopic[];
}): HumanReviewTrigger[] {
	const triggers: HumanReviewTrigger[] = [];

	if (!input.coverage.full) {
		triggers.push({
			kind: "coverage",
			label: "Incomplete review coverage",
			paths: [],
			detail: input.coverage.reasons.join("; ") || "not all changed files were AI-reviewed",
		});
	}

	const policyMatches = input.changedPaths.filter((p) => matchesAny(p, BUILTIN_POLICY_PATHS));
	if (policyMatches.length > 0) {
		triggers.push({
			kind: "policy_path",
			label: "Security/policy configuration",
			paths: policyMatches,
		});
	}

	const policySet = new Set(policyMatches);
	const humanMatches = input.changedPaths.filter((p) => !policySet.has(p) && matchesAny(p, input.humanPaths));
	if (humanMatches.length > 0) {
		triggers.push({
			kind: "human_path",
			label: "Sensitive path",
			paths: humanMatches,
		});
	}

	if (input.respectCodeowners && input.codeownerRules.length > 0) {
		const byOwners = new Map<string, { owners: string[]; paths: string[] }>();
		for (const p of input.changedPaths) {
			const res = codeownersFor(input.codeownerRules, p);
			if (res.catchAll || res.owners.length === 0) continue;
			const key = res.owners.join(" ");
			const group = byOwners.get(key) ?? { owners: res.owners, paths: [] };
			group.paths.push(p);
			byOwners.set(key, group);
		}
		for (const { owners, paths } of byOwners.values()) {
			triggers.push({
				kind: "codeowners",
				// The label keeps owners in backticks (it's shown in the check run, where a mention means nothing); the PR
				// description mentions them for real from `owners` (src/review/render.ts `ownerMention`).
				label: `Code owners (${owners.map((o) => `\`${o}\``).join(", ")})`,
				paths,
				owners,
				topics: reviewTopics(paths, input.topics ?? []),
			});
		}
	}

	return triggers;
}
