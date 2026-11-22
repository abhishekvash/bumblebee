/**
 * Pure ledger transitions for the `publish` phase:
 *   - reconcile aggregated findings, posted comments, and fixed/possibly-fixed entries into the next ledger;
 *   - decide which resolved-fixed review threads are safe to auto-resolve (never a thread with a human reply or
 *     another still-open finding);
 *   - merge into the live ledger on commit so waivers/suppressions recorded concurrently by a reply always win.
 */
import { isDeterministic, originKey } from "../core/finding.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import type { Aggregated } from "./aggregate.ts";

export type ThreadState = { id: string; isResolved: boolean; replies: readonly { author: string }[] };
export type ResolveTarget = { fp: string; commentId: number; threadId: string };

export function reconcileLedger(a: {
	ledger: Readonly<Record<string, LedgerEntry>>;
	agg: Aggregated;
	headSha: string;
	posted: ReadonlyMap<string, number>;
	rejectedFps: ReadonlySet<string>;
	threadByComment: ReadonlyMap<number, ThreadState>;
	botLogin: string;
}): {
	nextLedger: Record<string, LedgerEntry>;
	fixedNow: LedgerEntry[];
	possiblyFixed: LedgerEntry[];
	resolveTargets: ResolveTarget[];
} {
	const nextLedger: Record<string, LedgerEntry> = { ...a.ledger };
	for (const pl of a.agg.all) {
		const f = pl.finding;
		const prev = nextLedger[pl.fp];
		const shownInSummary = a.agg.summaryOnly.some((x) => x.fp === pl.fp) || a.rejectedFps.has(pl.fp);
		// a finding that comes back (was fixed) and is now summary-only has no live comment: its old thread is
		// resolved, so it must be listed in the summary again rather than counted as "already commented"
		const reopened = prev?.status === "fixed";
		const commentId = a.posted.get(pl.fp) ?? (reopened && shownInSummary ? null : (prev?.commentId ?? null));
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
			threadId: commentId
				? (a.threadByComment.get(commentId)?.id ?? prev?.threadId ?? null)
				: reopened
					? null
					: (prev?.threadId ?? null),
			inSummary: reopened ? shownInSummary : prev?.inSummary || shownInSummary,
			waiver: prev?.waiver ?? null,
			suppressedBy: prev?.suppressedBy ?? null,
		};
	}

	const fixedNow: LedgerEntry[] = [];
	const resolveTargets: ResolveTarget[] = [];
	for (const fp of a.agg.fixed) {
		const e = nextLedger[fp];
		if (!e) continue;
		// never auto-resolve a thread with a human reply unless it agrees
		const t = e.commentId ? a.threadByComment.get(e.commentId) : undefined;
		const humanReplied = (t?.replies ?? []).some((r) => r.author !== a.botLogin);
		const threadStillOpen = Object.values(nextLedger).some(
			(o) => o.fp !== fp && o.threadId === e.threadId && o.status === "open" && !a.agg.fixed.includes(o.fp),
		);
		if (e.commentId && e.threadId && !humanReplied && !t?.isResolved && !threadStillOpen)
			resolveTargets.push({ fp, commentId: e.commentId, threadId: e.threadId });
		const fixedEntry: LedgerEntry = { ...e, status: "fixed", lastSeenSha: a.headSha };
		nextLedger[fp] = fixedEntry;
		fixedNow.push(fixedEntry);
	}

	const possiblyFixed = a.agg.possiblyFixed.map((fp) => nextLedger[fp]).filter((e): e is LedgerEntry => !!e);
	for (const e of possiblyFixed) nextLedger[e.fp] = { ...e, status: "unknown" };

	return { nextLedger, fixedNow, possiblyFixed, resolveTargets };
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
