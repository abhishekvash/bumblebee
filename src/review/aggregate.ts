/**
 * Presentation pipeline (never affects the gate):
 *   anchor → dedupe across tools → diff against ledger (new / still open / fixed / unknown) →
 *   minSeverity for AI + per-PR suppressions → rank → group same-rule hits within one hunk.
 */
import type { LedgerEntry } from "../durable/docs.ts";
import type { Anchor, AnchorMap } from "../github/diff.ts";
import { type Finding, fingerprint, isDeterministic, originKey, SEVERITY_RANK, type Severity } from "./finding.ts";

export type Placed = { fp: string; finding: Finding; anchor: Anchor | undefined };
export type CommentGroup = { anchor: Anchor; members: Placed[] };

export type Aggregated = {
	/** Everything seen in this run (deduped), with fingerprints. */
	all: Placed[];
	/** New this run and visible: post as inline comments (grouped). */
	inline: CommentGroup[];
	/** New this run, visible, but not anchorable: summary only. */
	summaryOnly: Placed[];
	/** Previously open, now gone, from a scanner that completed OK: deterministic → fixed. */
	fixed: string[];
	/** Previously open AI/design findings on files touched by this delta: "possibly fixed" (not resolved). */
	possiblyFixed: string[];
	/** Hidden by minSeverity or suppression. */
	hidden: number;
};

export type AggregateInput = {
	findings: readonly Finding[];
	anchors: AnchorMap;
	ledger: Readonly<Record<string, LedgerEntry>>;
	minSeverity: Severity;
	/** Scanners that completed OK this run (only those can mark their findings fixed). */
	completedScanners: ReadonlySet<string>;
	/** Paths changed since the last reviewed SHA (incremental), or all PR paths (full). */
	deltaPaths: ReadonlySet<string>;
	/** Origins that ran this time (AI/design/check groups that re-reviewed the delta). */
	reranOrigins: ReadonlySet<string>;
};

export function aggregate(input: AggregateInput): Aggregated {
	const seen = new Map<string, Placed>();
	for (const f of input.findings) {
		const fp = fingerprint(f);
		const prev = seen.get(fp);
		if (prev && SEVERITY_RANK[prev.finding.severity] >= SEVERITY_RANK[f.severity]) continue;
		seen.set(fp, { fp, finding: f, anchor: input.anchors.anchor(f.path, f.startLine, f.endLine, f.side ?? "RIGHT") });
	}
	// cross-tool dedupe: same path + overlapping lines + same category → keep the most severe deterministic one
	const byLoc = new Map<string, Placed>();
	for (const p of seen.values()) {
		const k = `${p.finding.path}|${p.anchor ? `${p.anchor.side}:${p.anchor.line}` : `L${p.finding.startLine}`}|${p.finding.category ?? ""}`;
		const prev = byLoc.get(k);
		if (!prev) {
			byLoc.set(k, p);
			continue;
		}
		const better =
			isDeterministic(p.finding) !== isDeterministic(prev.finding)
				? isDeterministic(p.finding)
				: SEVERITY_RANK[p.finding.severity] > SEVERITY_RANK[prev.finding.severity];
		if (better) byLoc.set(k, p);
	}
	// AI duplicates of a deterministic finding on the same line are dropped; distinct categories survive.
	const all = [...seen.values()];
	const kept = new Set(byLoc.values());
	// Two AI reviewers (Opus main + Sol batches) on the same file within ±2 lines: keep one, prefer main (Opus),
	// then higher severity; record agreement so the comment can say both found it.
	const aiKept = [...kept].filter((p) => p.finding.origin.kind === "ai");
	for (const p of aiKept) {
		if (!kept.has(p)) continue;
		for (const q of aiKept) {
			if (p === q || !kept.has(q) || p.finding.path !== q.finding.path) continue;
			const a = p.finding;
			const b = q.finding;
			if (a.startLine > b.endLine + 2 || b.startLine > a.endLine + 2) continue;
			const ra = a.origin.kind === "ai" ? a.origin.reviewer : "";
			const rb = b.origin.kind === "ai" ? b.origin.reviewer : "";
			if (ra === rb) continue; // same reviewer flagged two nearby issues: keep both
			const keepP = ra === "main" || (rb !== "main" && SEVERITY_RANK[a.severity] >= SEVERITY_RANK[b.severity]);
			const [win, lose] = keepP ? [p, q] : [q, p];
			kept.delete(lose);
			const agreed = new Set([
				...((win.finding.meta?.agreedBy as string[] | undefined) ?? [ra === "main" || keepP ? ra : rb]),
				ra,
				rb,
			]);
			win.finding = { ...win.finding, meta: { ...win.finding.meta, agreedBy: [...agreed] } };
			if (!keepP) break;
		}
	}

	const hiddenSet = new Set<string>();
	const fresh: Placed[] = [];
	for (const p of all) {
		const prev = input.ledger[p.fp];
		const deterministic = isDeterministic(p.finding);
		// pre-existing scanner debt (present at merge-base) is neither blocking nor shown inline: it isn't this PR's change
		if (p.finding.meta?.preexisting === true) {
			hiddenSet.add(p.fp);
			continue;
		}
		// funnel: the consolidator's placement wins; refuted/unverified claims and summary/merged findings are listed in
		// the summary only (still "seen", so not marked fixed)
		const verdict = p.finding.meta?.verify;
		const placement = p.finding.meta?.placement;
		if (!p.finding.blocking && (placement === "merged" || placement === "summary")) {
			hiddenSet.add(p.fp);
			continue;
		}
		if (placement !== "inline" && (verdict === "refuted" || verdict === "unverified") && !p.finding.blocking) {
			hiddenSet.add(p.fp);
			continue;
		}
		if (!kept.has(p) && !deterministic) {
			hiddenSet.add(p.fp);
			continue;
		}
		if (
			!deterministic &&
			placement !== "inline" &&
			SEVERITY_RANK[p.finding.severity] < SEVERITY_RANK[input.minSeverity]
		) {
			hiddenSet.add(p.fp);
			continue;
		}
		if (prev?.status === "suppressed" || prev?.status === "waived") continue;
		if (prev && prev.status === "open" && (prev.commentId !== null || prev.inSummary)) continue; // already shown
		fresh.push(p);
	}

	const currentFps = new Set(all.map((p) => p.fp));
	const fixed: string[] = [];
	const possiblyFixed: string[] = [];
	for (const e of Object.values(input.ledger)) {
		if (e.status !== "open" || currentFps.has(e.fp)) continue;
		const tool = e.origin.startsWith("scanner:") ? e.origin.slice(8) : null;
		if (e.deterministic && tool && input.completedScanners.has(tool)) fixed.push(e.fp);
		else if (!e.deterministic && input.deltaPaths.has(e.path) && input.reranOrigins.has(e.origin))
			possiblyFixed.push(e.fp);
	}

	fresh.sort(
		(a, b) =>
			Number(isDeterministic(b.finding)) - Number(isDeterministic(a.finding)) ||
			SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity] ||
			a.finding.path.localeCompare(b.finding.path) ||
			a.finding.startLine - b.finding.startLine,
	);

	const inline: CommentGroup[] = [];
	const summaryOnly: Placed[] = [];
	const groupIndex = new Map<string, CommentGroup>();
	for (const p of fresh) {
		// design findings live in the Design section, unless the Opus pass kept them at or above minSeverity
		if (p.finding.origin.kind === "design" && p.finding.meta?.placement !== "inline") continue;
		if (!p.anchor) {
			summaryOnly.push(p);
			continue;
		}
		const hunk =
			input.anchors
				.file(p.finding.path)
				?.hunks.findIndex((h) => (p.anchor!.side === "RIGHT" ? h.right : h.left).has(p.anchor!.line)) ?? -1;
		const gk = `${originKey(p.finding.origin)}|${p.finding.rule}|${p.anchor.path}|${hunk}`;
		const g = groupIndex.get(gk);
		if (g && hunk >= 0) g.members.push(p);
		else {
			const ng = { anchor: p.anchor, members: [p] };
			groupIndex.set(gk, ng);
			inline.push(ng);
		}
	}
	return { all, inline, summaryOnly, fixed, possiblyFixed, hidden: hiddenSet.size };
}
