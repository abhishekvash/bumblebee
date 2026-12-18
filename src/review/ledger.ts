/**
 * Pure ledger transitions for the `publish` phase:
 *   - reconcile aggregated findings, posted comments, recheck verdicts, and fixed/possibly-fixed entries;
 *   - decide which resolved-fixed review threads are safe to auto-resolve (never a thread with a human reply,
 *     another still-open finding, or a single-signal high/critical AI recheck);
 *   - merge into the live ledger on commit so waivers/suppressions recorded concurrently by a reply always win.
 */
import { type Finding, isDeterministic, originKey, SEVERITY_RANK } from "../core/finding.ts";
import type { FindingDisposition, LedgerEntry } from "../durable/docs.ts";
import type { Aggregated } from "./aggregate.ts";

export type ThreadState = {
	id: string;
	isResolved: boolean;
	resolvedBy?: string | null;
	replies: readonly { author: string }[];
};
export type ResolveTarget = { fp: string; commentId: number; threadId: string };

function dispositionOf(f: Finding, commentId: number | null, inSummary: boolean): FindingDisposition {
	if (f.meta?.preexisting === true) return "preexisting";
	if (f.meta?.verify === "refuted") return "refuted";
	if (f.meta?.placement === "merged") return "merged";
	if (f.origin.kind === "design") return "design";
	if (f.blocking || commentId !== null || inSummary) return "fix";
	// the consolidator wanted it inline; only the repo's maxInline cap kept the comment off the PR
	if (f.meta?.capped === true) return "fix";
	const v = f.meta?.verify;
	const p = f.meta?.placement;
	const isHunter = f.origin.kind === "ai" && f.origin.reviewer === "hunt";
	if (
		p === "summary" ||
		isHunter ||
		(f.origin.kind !== "scanner" && v === "confirmed" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium) ||
		(f.origin.kind === "ai" && v === "unverified" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high)
	) {
		return "worth";
	}
	return "minor";
}

function claimExcerpt(f: Finding): string {
	const full = [f.title, f.meta?.trigger ? `Trigger: ${f.meta.trigger}` : "", f.body.trim()]
		.filter(Boolean)
		.join(" — ");
	if (full.length <= 600) return full;
	const sites = f.meta?.alsoAffected;
	if (!sites || sites.length === 0) return full.slice(0, 600);
	const suffix = `\nAlso affected: ${sites.join(", ")}`.slice(0, 400);
	const head = full.slice(0, Math.max(200, 600 - suffix.length));
	return head.includes(sites[0] ?? "") ? full.slice(0, 600) : `${head}${suffix}`;
}

function mergeRelatedPaths(
	f: Finding,
	prevPaths: readonly string[] | undefined,
	reviewedPaths: ReadonlySet<string> | undefined,
	prPaths: ReadonlySet<string> | undefined,
): string[] | undefined {
	const current = (f.meta?.alsoAffected ?? [])
		.map((s) => s.replace(/:\d+(?:-\d+)?$/, ""))
		.filter((p) => p && p !== f.path);
	// Current consolidation is authoritative for paths reviewed in this run; preserve only unreviewed, still-in-PR
	// siblings from `prev` so incremental re-reports don't drop untouched siblings and fixed siblings never stick.
	const kept =
		reviewedPaths && prevPaths?.length
			? prevPaths.filter((p) => p !== f.path && !reviewedPaths.has(p) && (!prPaths || prPaths.has(p)))
			: [];
	const merged = [...new Set([...current, ...kept])];
	return merged.length > 0 ? merged : undefined;
}

export function reconcileLedger(a: {
	ledger: Readonly<Record<string, LedgerEntry>>;
	agg: Aggregated;
	headSha: string;
	posted: ReadonlyMap<string, number>;
	rejectedFps: ReadonlySet<string>;
	threadByComment: ReadonlyMap<number, ThreadState>;
	botLogin: string;
	recheckVerdicts?: Readonly<Record<string, { status: "fixed" | "still_open" | "unverified"; note?: string }>>;
	/** Paths reviewed in this run (`deltaPaths`), used to make `relatedPaths` authoritative for reviewed files only. */
	reviewedPaths?: ReadonlySet<string>;
	/** All paths currently in the PR (`changedPaths`), used to prune reverted/deleted `relatedPaths`. */
	prPaths?: ReadonlySet<string>;
}): {
	nextLedger: Record<string, LedgerEntry>;
	fixedNow: LedgerEntry[];
	possiblyFixed: LedgerEntry[];
	resolveTargets: ResolveTarget[];
	fixedNoteTargets: ResolveTarget[];
} {
	const nextLedger: Record<string, LedgerEntry> = { ...a.ledger };
	const seenInRun = new Set<string>();

	for (const pl of a.agg.all) {
		seenInRun.add(pl.fp);
		const f = pl.finding;
		const prev = nextLedger[pl.fp];
		const shownInSummary = a.agg.summaryOnly.some((x) => x.fp === pl.fp) || a.rejectedFps.has(pl.fp);
		// a finding that comes back (was fixed) and is now summary-only has no live comment: its old thread is
		// resolved, so it must be listed in the summary again rather than counted as "already commented"
		const reopened = prev?.status === "fixed";
		const commentId = a.posted.get(pl.fp) ?? (reopened && shownInSummary ? null : (prev?.commentId ?? null));
		const inSummary = reopened ? shownInSummary : prev?.inSummary || shownInSummary;
		const t = commentId !== null ? a.threadByComment.get(commentId) : undefined;
		const resolvedBy = t ? (t.isResolved ? (t.resolvedBy ?? null) : null) : prev?.resolvedBy;
		const verify = f.meta?.verify === "confirmed" || f.meta?.verify === "unverified" ? f.meta.verify : prev?.verify;
		const impact = f.meta?.impact ?? prev?.impact;
		const claim = claimExcerpt(f) || prev?.claim;
		const relatedPaths = mergeRelatedPaths(f, prev?.relatedPaths, a.reviewedPaths, a.prPaths);
		const disposition = dispositionOf(f, commentId, inSummary);

		nextLedger[pl.fp] = {
			fp: pl.fp,
			origin: originKey(f.origin),
			rule: f.rule,
			path: f.path,
			startLine: f.startLine,
			endLine: f.endLine,
			side: f.side ?? "RIGHT",
			severity: f.severity,
			title: f.title,
			deterministic: isDeterministic(f),
			blocking: !!f.blocking,
			status: prev?.status === "waived" || prev?.status === "suppressed" ? prev.status : "open",
			firstSeenSha: prev?.firstSeenSha ?? a.headSha,
			lastSeenSha: a.headSha,
			commentId,
			threadId: commentId ? (t?.id ?? prev?.threadId ?? null) : reopened ? null : (prev?.threadId ?? null),
			inSummary,
			waiver: prev?.waiver ?? null,
			suppressedBy: prev?.suppressedBy ?? null,
			...(verify !== undefined ? { verify } : {}),
			...(impact !== undefined ? { impact } : {}),
			disposition,
			...(claim ? { claim } : {}),
			...(relatedPaths ? { relatedPaths } : {}),
			...(resolvedBy !== undefined ? { resolvedBy } : {}),
			...(prev?.recheck ? { recheck: prev.recheck } : {}),
		};
	}

	// Sync resolvedBy for all ledger entries not seen this run so thread resolution state stays current.
	for (const [fp, e] of Object.entries(nextLedger)) {
		if (seenInRun.has(fp) || e.commentId === null) continue;
		const t = a.threadByComment.get(e.commentId);
		if (!t) continue;
		const resolvedBy = t.isResolved ? (t.resolvedBy ?? null) : null;
		nextLedger[fp] = { ...e, resolvedBy };
	}

	const singleSignal = new Set(a.agg.singleSignalFixed ?? []);
	const fixedNow: LedgerEntry[] = [];
	const resolveTargets: ResolveTarget[] = [];
	const fixedNoteTargets: ResolveTarget[] = [];

	for (const fp of a.agg.fixed) {
		const e = nextLedger[fp];
		if (!e) continue;
		// never auto-resolve a thread with a human reply unless it agrees
		const t = e.commentId ? a.threadByComment.get(e.commentId) : undefined;
		const humanReplied = (t?.replies ?? []).some((r) => r.author !== a.botLogin);
		const threadStillOpen = Object.values(nextLedger).some(
			(o) => o.fp !== fp && o.threadId === e.threadId && o.status === "open" && !a.agg.fixed.includes(o.fp),
		);
		if (e.commentId && e.threadId && !humanReplied && !t?.isResolved && !threadStillOpen) {
			resolveTargets.push({ fp, commentId: e.commentId, threadId: e.threadId });
		}
		const fixedEntry: LedgerEntry = { ...e, status: "fixed", lastSeenSha: a.headSha };
		nextLedger[fp] = fixedEntry;
		fixedNow.push(fixedEntry);
	}

	const possiblyFixed = a.agg.possiblyFixed
		.filter((fp) => a.recheckVerdicts?.[fp]?.status !== "still_open")
		.map((fp) => nextLedger[fp])
		.filter((e): e is LedgerEntry => !!e);
	for (const e of possiblyFixed) nextLedger[e.fp] = { ...e, status: "unknown" };

	// H-A: A single-signal recheck "fixed" verdict on high/critical AI never promotes status to "fixed" (nor enters
	// fixedNow) without a second signal. Keep it at status "unknown" (c=0.5, band <=3) and notify at most once.
	const possiblyFixedSet = new Set(possiblyFixed.map((e) => e.fp));
	for (const fp of singleSignal) {
		if (seenInRun.has(fp)) continue;
		const e = nextLedger[fp];
		if (!e || e.status === "waived" || e.status === "suppressed") continue;
		const t = e.commentId ? a.threadByComment.get(e.commentId) : undefined;
		const humanReplied = (t?.replies ?? []).some((r) => r.author !== a.botLogin);
		const threadStillOpen = Object.values(nextLedger).some(
			(o) => o.fp !== fp && o.threadId === e.threadId && o.status === "open" && !a.agg.fixed.includes(o.fp),
		);
		if (
			e.commentId &&
			e.threadId &&
			!humanReplied &&
			!t?.isResolved &&
			!threadStillOpen &&
			e.recheck?.status !== "fixed"
		) {
			fixedNoteTargets.push({ fp, commentId: e.commentId, threadId: e.threadId });
		}
		const note = a.recheckVerdicts?.[fp]?.note ? { note: a.recheckVerdicts[fp].note } : {};
		const updated: LedgerEntry = {
			...e,
			status: "unknown",
			recheck: { sha: a.headSha, status: "fixed", ...note },
		};
		nextLedger[fp] = updated;
		if (!possiblyFixedSet.has(fp)) {
			possiblyFixed.push(updated);
			possiblyFixedSet.add(fp);
		} else {
			const idx = possiblyFixed.findIndex((p) => p.fp === fp);
			if (idx >= 0) possiblyFixed[idx] = updated;
		}
	}

	// Apply recheck verdicts AFTER possiblyFixed so:
	//   - `seen again this run > recheck fixed` (seenInRun skipped);
	//   - `recheck still_open > possiblyFixed` (restores status "open" and persists recheck);
	//   - `singleSignal` already transitioned to "unknown" above is not overwritten to "fixed".
	for (const [fp, rv] of Object.entries(a.recheckVerdicts ?? {})) {
		if (seenInRun.has(fp) || singleSignal.has(fp)) continue;
		const e = nextLedger[fp];
		if (!e || e.status === "waived" || e.status === "suppressed") continue;
		const note = rv.note ? { note: rv.note } : {};
		if (rv.status === "fixed") {
			nextLedger[fp] = {
				...e,
				status: "fixed",
				lastSeenSha: a.headSha,
				recheck: { sha: a.headSha, status: "fixed", ...note },
			};
		} else if (rv.status === "still_open") {
			nextLedger[fp] = {
				...e,
				...(e.status === "unknown" ? { status: "open" as const } : {}),
				recheck: { sha: a.headSha, status: "confirmed", ...note },
			};
		} else {
			nextLedger[fp] = {
				...e,
				recheck: { sha: a.headSha, status: "unverified", ...note },
			};
		}
	}

	return { nextLedger, fixedNow, possiblyFixed, resolveTargets, fixedNoteTargets };
}

/**
 * Merge `nextLedger` into the live `current` ledger at commit time: a waiver or suppression recorded by a reply
 * while `publish` was running wins over the snapshot `baseSnapshot` taken at the start of `publish`.
 */
export function mergeConcurrentLedger(
	current: Readonly<Record<string, LedgerEntry>>,
	baseSnapshot: Readonly<Record<string, LedgerEntry>>,
	nextLedger: Readonly<Record<string, LedgerEntry>>,
): Record<string, LedgerEntry> {
	const merged: Record<string, LedgerEntry> = { ...current };
	for (const [fp, e] of Object.entries(nextLedger)) {
		const cur = current[fp];
		const was = baseSnapshot[fp];
		const changedMeanwhile =
			cur &&
			(cur.status !== was?.status || cur.waiver?.at !== was?.waiver?.at || cur.suppressedBy !== was?.suppressedBy);
		merged[fp] =
			cur && changedMeanwhile && (cur.status === "waived" || cur.status === "suppressed")
				? { ...e, status: cur.status, waiver: cur.waiver, suppressedBy: cur.suppressedBy }
				: e;
	}
	return merged;
}
