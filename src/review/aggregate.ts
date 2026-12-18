/**
 * Presentation pipeline (never affects the gate):
 *   anchor → dedupe across tools → diff against ledger (new / still open / fixed / unknown) →
 *   minSeverity for AI + per-PR suppressions → rank → one comment per finding.
 */
import {
	type Finding,
	fingerprint,
	isDeterministic,
	originKey,
	SEVERITY_RANK,
	type Severity,
} from "../core/finding.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import type { Anchor, AnchorMap } from "../github/diff.ts";

export type Placed = { fp: string; finding: Finding; anchor: Anchor | undefined };
export type CommentGroup = { anchor: Anchor; members: Placed[] };

export type Aggregated = {
	/** Everything seen in this run (deduped), with fingerprints. */
	all: Placed[];
	/** New this run and visible: post as inline comments (grouped). */
	inline: CommentGroup[];
	/** New this run, visible, but not anchorable: summary only. */
	summaryOnly: Placed[];
	/** Visible non-design findings re-reported this run that were already shown in `ledger`. */
	alreadyShown?: Placed[];
	/** Previously open, now gone, from a scanner that completed OK: deterministic → fixed. */
	fixed: string[];
	/** High/critical AI findings marked fixed by recheck without stage-1 re-read agreement (mark fixed, keep thread open). */
	singleSignalFixed?: string[];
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
	/**
	 * Paths each completed scanner actually analysed (scanner name → paths). A scanner can only mark an entry fixed on a
	 * path it covered (e.g. not on a newly excluded path). Scanners without an entry cover the whole PR (commit range,
	 * manifests).
	 */
	scannerCoverage?: ReadonlyMap<string, ReadonlySet<string>>;
	/** Deterministic focused checks: origin (`check:<name>`) → paths it scanned this run. */
	checkCoverage?: ReadonlyMap<string, ReadonlySet<string>>;
	/** Paths changed in the whole PR (merge base → head); a scanner finding on a path no longer in it is gone. */
	prPaths?: ReadonlySet<string>;
	/**
	 * The review plan's coverage: per AI or LLM-check origin, the paths it actually re-read this run. When given, an
	 * open AI/LLM finding turns "possibly fixed" only on a path its origin re-read (a path in no unit never does).
	 */
	reread?: Readonly<Record<string, readonly string[]>>;
	/** Stage-2 recheck verdicts by finding fingerprint (`fixed` / `still_open` / `unverified`). */
	recheckVerdicts?: Readonly<Record<string, { status: "fixed" | "still_open" | "unverified"; note?: string }>>;
};

export function aggregate(input: AggregateInput): Aggregated {
	const seen = new Map<string, Placed>();
	for (const f of input.findings) {
		const fp = fingerprint(f);
		const prev = seen.get(fp);
		if (prev && SEVERITY_RANK[prev.finding.severity] >= SEVERITY_RANK[f.severity]) continue;
		seen.set(fp, { fp, finding: f, anchor: input.anchors.anchor(f.path, f.startLine, f.endLine, f.side ?? "RIGHT") });
	}
	// cross-tool dedupe: same path + anchor + category from DIFFERENT origins → keep the deterministic, then most severe
	// one. Two findings from the same origin are distinct reports (different fingerprints), and a finding the
	// consolidator explicitly placed inline is never dropped here. Only non-deterministic losers are hidden below:
	// deterministic findings keep their own comment and fix/resolve lifecycle.
	const byLoc = new Map<string, Placed>();
	const dropped = new Set<Placed>();
	for (const p of seen.values()) {
		const k = `${p.finding.path}|${p.anchor ? `${p.anchor.side}:${p.anchor.line}` : `L${p.finding.startLine}`}|${p.finding.category ?? ""}`;
		const prev = byLoc.get(k);
		if (!prev) {
			byLoc.set(k, p);
			continue;
		}
		if (originKey(prev.finding.origin) === originKey(p.finding.origin)) continue;
		const better =
			isDeterministic(p.finding) !== isDeterministic(prev.finding)
				? isDeterministic(p.finding)
				: SEVERITY_RANK[p.finding.severity] > SEVERITY_RANK[prev.finding.severity];
		// a finding that would be hidden anyway (below minSeverity, suppressed, waived) can't take the place of a visible one
		const hiddenAnyway = (x: Placed) => {
			const st = input.ledger[x.fp]?.status;
			return (
				st === "suppressed" ||
				st === "waived" ||
				(!isDeterministic(x.finding) &&
					x.finding.meta?.placement !== "inline" &&
					SEVERITY_RANK[x.finding.severity] < SEVERITY_RANK[input.minSeverity])
			);
		};
		const preferP = hiddenAnyway(prev) !== hiddenAnyway(p) ? hiddenAnyway(prev) : better;
		const [win, lose] = preferP ? [p, prev] : [prev, p];
		byLoc.set(k, win);
		if (lose.finding.meta?.placement !== "inline") dropped.add(lose);
	}
	const all = [...seen.values()];
	const kept = new Set(all.filter((p) => !dropped.has(p)));
	// Fallback when consolidation didn't run or left a finding unplaced: two AI reviewers (OCR + hunter) on the same
	// file, side and category within ±2 lines → keep the higher-severity one and record agreement.
	const aiKept = [...kept].filter((p) => p.finding.origin.kind === "ai" && p.finding.meta?.placement === undefined);
	for (const p of aiKept) {
		if (!kept.has(p)) continue;
		for (const q of aiKept) {
			if (p === q || !kept.has(q) || p.finding.path !== q.finding.path) continue;
			const a = p.finding;
			const b = q.finding;
			if ((a.side ?? "RIGHT") !== (b.side ?? "RIGHT") || (a.category ?? "") !== (b.category ?? "")) continue;
			if (a.startLine > b.endLine + 2 || b.startLine > a.endLine + 2) continue;
			const ra = a.origin.kind === "ai" ? a.origin.reviewer : "";
			const rb = b.origin.kind === "ai" ? b.origin.reviewer : "";
			if (ra === rb) continue; // same reviewer flagged two nearby issues: keep both
			const keepP = SEVERITY_RANK[a.severity] >= SEVERITY_RANK[b.severity];
			const [win, lose] = keepP ? [p, q] : [q, p];
			kept.delete(lose);
			const agreed = new Set([...(win.finding.meta?.agreedBy ?? [keepP ? ra : rb]), ra, rb]);
			win.finding = { ...win.finding, meta: { ...win.finding.meta, agreedBy: [...agreed] } };
			if (!keepP) break;
		}
	}
	// a duplicate hidden above (it lost to another tool's or reviewer's finding at its place) is that finding's twin:
	// it goes to the ledger as merged, never as a finding of its own that Merge Confidence would count a second time
	for (const p of all)
		if (!kept.has(p) && !isDeterministic(p.finding) && !p.finding.blocking && p.finding.meta?.placement !== "merged")
			p.finding = { ...p.finding, meta: { ...p.finding.meta, placement: "merged" } };

	const hiddenSet = new Set<string>();
	const fresh: Placed[] = [];
	const alreadyShown: Placed[] = [];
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
		if (prev && prev.status === "open" && (prev.commentId !== null || prev.inSummary)) {
			if (p.finding.origin.kind !== "design") alreadyShown.push(p);
			continue; // already shown
		}
		fresh.push(p);
	}

	const currentFps = new Set(all.map((p) => p.fp));
	const rereadBy = input.reread
		? new Map(Object.entries(input.reread).map(([o, ps]) => [o, new Set(ps)] as const))
		: undefined;
	const fixed: string[] = [];
	const singleSignalFixed: string[] = [];
	const possiblyFixed: string[] = [];
	for (const e of Object.values(input.ledger)) {
		if ((e.status !== "open" && e.status !== "unknown") || currentFps.has(e.fp)) continue;
		const recheck = input.recheckVerdicts?.[e.fp];
		const tool = e.origin.startsWith("scanner:") ? e.origin.slice(8) : null;
		// For cross-file consolidated findings, `gone` and `wasReread` must consider every still-live site, not just `e.path`.
		const allPaths = e.relatedPaths?.length ? [e.path, ...e.relatedPaths] : [e.path];
		const livePaths = input.prPaths ? allPaths.filter((p) => input.prPaths?.has(p)) : allPaths;
		// a file-scoped scanner covers only what it analysed, except a path that left the PR (deleted or reverted):
		// its finding can't still be there
		const gone = !!input.prPaths && livePaths.length === 0;
		const covered = tool ? gone || livePaths.every((p) => input.scannerCoverage?.get(tool)?.has(p) ?? true) : false;
		const pathReread = (p: string) =>
			rereadBy
				? (rereadBy.get(e.origin)?.has(p) ??
					(e.origin === "ai:ocr" ? rereadBy.get("ai:precision")?.has(p) : false) ??
					false)
				: input.deltaPaths.has(p) &&
					(input.reranOrigins.has(e.origin) || (e.origin === "ai:ocr" && input.reranOrigins.has("ai:precision")));
		const wasReread = !e.deterministic && !gone && livePaths.every(pathReread);

		if (recheck?.status === "fixed") {
			if (!e.deterministic && SEVERITY_RANK[e.severity] >= SEVERITY_RANK.high && !wasReread && !gone) {
				singleSignalFixed.push(e.fp);
			} else {
				fixed.push(e.fp);
			}
			continue;
		}
		if (recheck?.status === "still_open") continue;

		if (e.status === "open") {
			if (e.deterministic && tool && input.completedScanners.has(tool) && covered) fixed.push(e.fp);
			// a deterministic focused check that re-ran on this file with no hit there: fixed
			else if (e.deterministic && e.origin.startsWith("check:") && input.reranOrigins.has(e.origin)) {
				const scanned = input.checkCoverage?.get(e.origin);
				if (gone || livePaths.every((p) => (scanned ? scanned.has(p) : input.deltaPaths.has(p)))) fixed.push(e.fp);
			} else if (!e.deterministic && gone && e.side !== "LEFT") {
				// an AI finding on a file the PR no longer changes (fully reverted): the code it was about is gone
				fixed.push(e.fp);
			} else if (wasReread) possiblyFixed.push(e.fp);
		} else if (!e.deterministic && gone && e.side !== "LEFT") {
			// A previously unknown AI entry on a reverted/deleted file is now definitely gone.
			fixed.push(e.fp);
		}
	}

	fresh.sort(
		(a, b) =>
			Number(isDeterministic(b.finding)) - Number(isDeterministic(a.finding)) ||
			SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity] ||
			Number(a.finding.meta?.rank ?? 999) - Number(b.finding.meta?.rank ?? 999) ||
			a.finding.path.localeCompare(b.finding.path) ||
			a.finding.startLine - b.finding.startLine,
	);

	const inline: CommentGroup[] = [];
	const summaryOnly: Placed[] = [];
	for (const p of fresh) {
		// design findings live strictly in the ### Design summary section (never inline, never blocking)
		if (p.finding.origin.kind === "design") continue;
		if (!p.anchor) {
			summaryOnly.push(p);
			continue;
		}
		// one thread per finding: two distinct defects never share a comment (a title-only footnote went unread).
		// Findings about the same root cause were already merged by the consolidator: the keeper's comment carries
		// the merged text and the others are hidden. A deterministic thread is resolved when its finding is fixed, so
		// it must not carry another open finding either.
		inline.push({ anchor: p.anchor, members: [p] });
	}
	return {
		all,
		inline,
		summaryOnly,
		...(alreadyShown.length ? { alreadyShown } : {}),
		fixed,
		...(singleSignalFixed.length ? { singleSignalFixed } : {}),
		possiblyFixed,
		hidden: hiddenSet.size,
	};
}
