/**
 * Canonical finding extraction, triage state model, counts, and cross-iteration matching.
 * Single source of truth shared by `src/local/history.ts`, `src/local/fix-spec.ts`, and `src/tui/views/triage.ts`.
 */
import { SEVERITY_RANK } from "../core/finding.ts";
import type { FindingTier, LocalFinding, LocalReport } from "./types.ts";

export type TriageDecision = "keep" | "drop";

export type TriageState = {
	version: 1;
	updatedAt: number;
	decisions: Record<string, TriageDecision>;
	notes: Record<string, string>;
	includeDesign: boolean;
	exportedPath?: string;
};

export type TriagedFinding = LocalFinding & {
	tier: FindingTier;
};

export type TriageCounts = {
	blocking: number;
	fix: number;
	worth: number;
	low: number;
	unchecked: number;
	refuted: number;
	actionableTotal: number;
	kept: number;
	dropped: number;
	undecided: number;
};

const TIER_ORDER: Record<FindingTier, number> = {
	blocking: 0,
	fix: 1,
	worth: 2,
	low: 3,
	unchecked: 4,
	refuted: 5,
};

/** Whether a tier belongs in the default actionable triage queue (Blocking + Critical/High/Medium). */
export function isActionableTier(tier: FindingTier): boolean {
	return tier === "blocking" || tier === "fix" || tier === "worth";
}

/**
 * Extract the canonical, deduplicated list of findings across all buckets of a `LocalReport`.
 * Handles both v1 hydrated reports (`blockingFindings`, `worthFindings`, `funnelFindings`) and older reports.
 */
export function collectReportFindings(report: LocalReport): TriagedFinding[] {
	const seen = new Set<string>();
	const out: TriagedFinding[] = [];
	const push = (f: LocalFinding, tier: FindingTier) => {
		if (seen.has(f.fp)) return;
		seen.add(f.fp);
		out.push({ ...f, tier });
	};

	// 1. Blocking (hydrated 1:1 with gate.blocking, falling back to inline/summaryOnly or gate stub)
	if (report.blockingFindings && report.blockingFindings.length > 0) {
		for (const f of report.blockingFindings) push({ ...f, blocking: true }, "blocking");
	} else if (report.gate.blocking.length > 0) {
		const byFp = new Map<string, LocalFinding>();
		for (const f of [...report.inline, ...report.summaryOnly]) byFp.set(f.fp, f);
		for (const b of report.gate.blocking) {
			const hit = byFp.get(b.fp);
			push(
				hit
					? { ...hit, blocking: true }
					: {
							fp: b.fp,
							path: b.path,
							line: 1,
							endLine: 1,
							severity: "critical",
							title: b.title,
							body: `Blocking finding reported by \`${b.tool}\`.`,
							source: b.tool,
							blocking: true,
							verified: true,
							deterministic: true,
						},
				"blocking",
			);
		}
	}

	// 2. Fix before merge (Merge Confidence-counted critical/high/medium)
	for (const f of report.fix) push(f, "fix");

	// 3. Worth a look (summary-placed confirmed medium+ / hunter findings)
	if (report.worthFindings) {
		for (const f of report.worthFindings) push(f, "worth");
	} else if (report.funnel?.review.length) {
		for (const [idx, r] of report.funnel.review.entries()) {
			const fp = `funnel-review-${idx}-${r.path}:${r.line}`;
			push(
				{
					fp,
					path: r.path,
					line: r.line,
					endLine: r.line,
					severity: r.severity,
					title: r.title,
					body: r.note ? `${r.title} (${r.note})` : r.title,
					source: r.source,
					blocking: false,
					verified: Boolean(r.verified),
					...(r.deterministic ? { deterministic: true } : {}),
					...(r.note ? { note: r.note } : {}),
				},
				"worth",
			);
		}
	}

	// 4. Low, not scored
	for (const f of report.alsoOpen ?? []) push(f, "low");

	// 5. Extra funnel buckets (unchecked / refuted)
	if (report.funnelFindings) {
		for (const f of report.funnelFindings.unchecked) push(f, "unchecked");
		for (const f of report.funnelFindings.refuted) push(f, "refuted");
	} else if (report.funnel) {
		for (const [idx, r] of report.funnel.unchecked.entries()) {
			push(
				{
					fp: `funnel-unchecked-${idx}-${r.path}:${r.line}`,
					path: r.path,
					line: r.line,
					endLine: r.line,
					severity: r.severity,
					title: r.title,
					body: r.note ? `${r.title} (${r.note})` : r.title,
					source: r.source,
					blocking: false,
					verified: false,
					...(r.note ? { note: r.note } : {}),
				},
				"unchecked",
			);
		}
		for (const [idx, r] of report.funnel.refuted.entries()) {
			push(
				{
					fp: `funnel-refuted-${idx}-${r.path}:${r.line}`,
					path: r.path,
					line: r.line,
					endLine: r.line,
					severity: r.severity,
					title: r.title,
					body: r.note ? `Refuted by verifier: ${r.note}` : r.title,
					source: r.source,
					blocking: false,
					verified: false,
					...(r.note ? { note: r.note } : {}),
				},
				"refuted",
			);
		}
	}

	return out.sort(
		(a, b) =>
			TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
			SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
			a.path.localeCompare(b.path) ||
			a.line - b.line,
	);
}

/** Build initial triage state for a report: blocking items pre-marked `keep`, all others undecided. */
export function initialTriageState(report: LocalReport, now = Date.now()): TriageState {
	const decisions: Record<string, TriageDecision> = {};
	for (const f of collectReportFindings(report)) {
		if (f.tier === "blocking") decisions[f.fp] = "keep";
	}
	return {
		version: 1,
		updatedAt: now,
		decisions,
		notes: {},
		includeDesign: false,
	};
}

export function setDecision(
	state: TriageState,
	fp: string,
	decision: TriageDecision | undefined,
	now = Date.now(),
): TriageState {
	const decisions = { ...state.decisions };
	if (decision === undefined) delete decisions[fp];
	else decisions[fp] = decision;
	return { ...state, updatedAt: now, decisions };
}

export function cycleDecision(state: TriageState, fp: string, now = Date.now()): TriageState {
	const cur = state.decisions[fp];
	const next: TriageDecision | undefined = cur === undefined ? "keep" : cur === "keep" ? "drop" : undefined;
	return setDecision(state, fp, next, now);
}

export function setNote(state: TriageState, fp: string, note: string, now = Date.now()): TriageState {
	const notes = { ...state.notes };
	const trimmed = note.trim();
	if (trimmed) notes[fp] = trimmed;
	else delete notes[fp];
	return { ...state, updatedAt: now, notes };
}

export function keepAllUndecided(
	state: TriageState,
	findings: readonly TriagedFinding[],
	now = Date.now(),
): TriageState {
	const decisions = { ...state.decisions };
	for (const f of findings) {
		if (decisions[f.fp] === undefined) decisions[f.fp] = "keep";
	}
	return { ...state, updatedAt: now, decisions };
}

export function toggleDesign(state: TriageState, now = Date.now()): TriageState {
	return { ...state, updatedAt: now, includeDesign: !state.includeDesign };
}

/** Compute live triage counts over the canonical finding list (blocking + fix + worth = actionable queue). */
export function triageCounts(report: LocalReport, state: TriageState): TriageCounts {
	const all = collectReportFindings(report);
	let blocking = 0;
	let fix = 0;
	let worth = 0;
	let low = 0;
	let unchecked = 0;
	let refuted = 0;
	let kept = 0;
	let dropped = 0;
	let undecided = 0;

	for (const f of all) {
		switch (f.tier) {
			case "blocking":
				blocking++;
				break;
			case "fix":
				fix++;
				break;
			case "worth":
				worth++;
				break;
			case "low":
				low++;
				break;
			case "unchecked":
				unchecked++;
				break;
			case "refuted":
				refuted++;
				break;
		}
		const d = state.decisions[f.fp];
		if (d === "keep") kept++;
		else if (d === "drop") dropped++;
		else if (isActionableTier(f.tier)) undecided++;
	}

	return {
		blocking,
		fix,
		worth,
		low,
		unchecked,
		refuted,
		actionableTotal: blocking + fix + worth,
		kept,
		dropped,
		undecided,
	};
}

export type PriorMatch = {
	status: "new" | "persisting";
	priorDecision?: TriageDecision;
	priorNote?: string;
};

function titleTokens(s: string): Set<string> {
	return new Set(
		s
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, " ")
			.trim()
			.split(/\s+/)
			.filter((w) => w.length >= 3),
	);
}

function titleJaccard(a: string, b: string): number {
	const ta = titleTokens(a);
	const tb = titleTokens(b);
	if (ta.size === 0 || tb.size === 0) return a.trim().toLowerCase() === b.trim().toLowerCase() ? 1 : 0;
	let shared = 0;
	for (const w of ta) if (tb.has(w)) shared++;
	return shared / (ta.size + tb.size - shared);
}

/**
 * Match current findings against a previous review + triage state (by exact `fp`, falling back to same path with
 * overlapping line range ±5 lines AND title similarity, consuming each prior finding at most once, and never letting
 * a lower-severity prior drop suppress a higher-severity finding).
 */
export function matchPriorDecisions(
	current: readonly TriagedFinding[],
	priorReport: LocalReport,
	priorTriage: TriageState,
): Map<string, PriorMatch> {
	const priorFindings = collectReportFindings(priorReport);
	const byFp = new Map<string, TriagedFinding>();
	const byPath = new Map<string, TriagedFinding[]>();
	for (const pf of priorFindings) {
		byFp.set(pf.fp, pf);
		const list = byPath.get(pf.path) ?? [];
		list.push(pf);
		byPath.set(pf.path, list);
	}

	const consumed = new Set<string>();
	const out = new Map<string, PriorMatch>();
	for (const f of current) {
		let matched = byFp.get(f.fp);
		if (matched && consumed.has(matched.fp)) matched = undefined;
		if (!matched) {
			const candidates = byPath.get(f.path) ?? [];
			let bestScore = 0;
			for (const c of candidates) {
				if (consumed.has(c.fp)) continue;
				if (c.blocking !== f.blocking) continue;
				if (c.line > f.endLine + 5 || c.endLine < f.line - 5) continue;
				const sim = titleJaccard(c.title, f.title);
				if (sim >= 0.4 && sim > bestScore) {
					bestScore = sim;
					matched = c;
				}
			}
		}
		if (!matched) {
			out.set(f.fp, { status: "new" });
			continue;
		}
		consumed.add(matched.fp);
		const rawDecision = priorTriage.decisions[matched.fp];
		// Never allow a lower-severity prior drop to suppress a higher-severity finding
		const priorDecision =
			rawDecision === "drop" && SEVERITY_RANK[matched.severity] < SEVERITY_RANK[f.severity] ? undefined : rawDecision;
		const priorNote = priorTriage.notes[matched.fp];
		out.set(f.fp, {
			status: "persisting",
			...(priorDecision ? { priorDecision } : {}),
			...(priorNote ? { priorNote } : {}),
		});
	}
	return out;
}
