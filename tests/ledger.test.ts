import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LedgerEntry } from "../src/durable/docs.ts";
import type { Aggregated } from "../src/review/aggregate.ts";
import { mergeConcurrentLedger, reconcileLedger, type ThreadState } from "../src/review/ledger.ts";

function entry(overrides: Partial<LedgerEntry> & { fp: string }): LedgerEntry {
	return {
		origin: "scanner:opengrep",
		rule: "r1",
		path: "src/a.ts",
		startLine: 10,
		endLine: 10,
		side: "RIGHT",
		severity: "high",
		title: "Bug",
		deterministic: true,
		blocking: true,
		status: "open",
		firstSeenSha: "sha1",
		lastSeenSha: "sha1",
		commentId: 101,
		threadId: "PRRT_1",
		inSummary: false,
		waiver: null,
		suppressedBy: null,
		...overrides,
	};
}

describe("ledger reconciliation & concurrent merge", () => {
	it("auto-resolves fixed deterministic threads only when no human replied and no sibling remains open", () => {
		const eClean = entry({ fp: "fpClean", commentId: 10, threadId: "T_clean" });
		const eHuman = entry({ fp: "fpHuman", commentId: 20, threadId: "T_human" });
		const eGroupedFixed = entry({ fp: "fpGrp1", commentId: 30, threadId: "T_grp" });
		const eGroupedStillOpen = entry({ fp: "fpGrp2", commentId: 30, threadId: "T_grp" });
		const ePossibly = entry({
			fp: "fpPoss",
			origin: "ai:ocr",
			deterministic: false,
			blocking: false,
			commentId: 40,
			threadId: "T_poss",
		});

		const threads = new Map<number, ThreadState>([
			[10, { id: "T_clean", isResolved: false, replies: [] }],
			[20, { id: "T_human", isResolved: false, replies: [{ author: "dev" }] }],
			[30, { id: "T_grp", isResolved: false, replies: [] }],
		]);

		const agg: Aggregated = {
			all: [],
			inline: [],
			summaryOnly: [],
			fixed: ["fpClean", "fpHuman", "fpGrp1"],
			possiblyFixed: ["fpPoss"],
			hidden: 0,
		};

		const { nextLedger, fixedNow, possiblyFixed, resolveTargets } = reconcileLedger({
			ledger: {
				fpClean: eClean,
				fpHuman: eHuman,
				fpGrp1: eGroupedFixed,
				fpGrp2: eGroupedStillOpen,
				fpPoss: ePossibly,
			},
			agg,
			headSha: "sha2",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: threads,
			botLogin: "bumblebee[bot]",
		});

		assert.deepEqual(resolveTargets, [{ fp: "fpClean", commentId: 10, threadId: "T_clean" }]);
		assert.equal(fixedNow.length, 3);
		assert.equal(nextLedger.fpClean?.status, "fixed");
		assert.equal(nextLedger.fpHuman?.status, "fixed");
		assert.equal(possiblyFixed.length, 1);
		assert.equal(nextLedger.fpPoss?.status, "unknown");
	});

	it("clears stale commentId/threadId when a previously fixed finding reopens as summary-only", () => {
		const prev = entry({ fp: "fpReopen", status: "fixed", commentId: 99, threadId: "T_old" });
		const finding = {
			origin: { kind: "scanner" as const, tool: "opengrep" },
			rule: "r1",
			path: "src/a.ts",
			startLine: 10,
			endLine: 10,
			severity: "high" as const,
			title: "Bug",
			body: "desc",
			blocking: true,
		};
		const placed = { fp: "fpReopen", finding, anchor: undefined };
		const { nextLedger } = reconcileLedger({
			ledger: { fpReopen: prev },
			agg: { all: [placed], inline: [], summaryOnly: [placed], fixed: [], possiblyFixed: [], hidden: 0 },
			headSha: "sha3",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map(),
			botLogin: "bumblebee[bot]",
		});
		assert.equal(nextLedger.fpReopen?.status, "open");
		assert.equal(nextLedger.fpReopen?.commentId, null);
		assert.equal(nextLedger.fpReopen?.threadId, null);
		assert.equal(nextLedger.fpReopen?.inSummary, true);
	});

	it("preserves waivers and suppressions written concurrently while publish was in flight", () => {
		const base = { fp1: entry({ fp: "fp1", status: "open" }), fp2: entry({ fp: "fp2", status: "open" }) };
		const current = {
			fp1: entry({
				fp: "fp1",
				status: "waived",
				waiver: { by: "lead", reason: "accepted risk", at: 12345 },
			}),
			fp2: entry({ fp: "fp2", status: "suppressed", suppressedBy: "dev" }),
			fpExtra: entry({ fp: "fpExtra", status: "open" }),
		};
		const nextLedger = {
			fp1: entry({ fp: "fp1", status: "open", lastSeenSha: "sha2", commentId: 500 }),
			fp2: entry({ fp: "fp2", status: "open", lastSeenSha: "sha2" }),
		};
		const merged = mergeConcurrentLedger(current, base, nextLedger);
		assert.equal(merged.fp1?.status, "waived");
		assert.equal(merged.fp1?.waiver?.by, "lead");
		assert.equal(merged.fp1?.commentId, 500); // publish's commentId kept alongside waiver
		assert.equal(merged.fp2?.status, "suppressed");
		assert.equal(merged.fp2?.suppressedBy, "dev");
		assert.ok(merged.fpExtra, "entries already in current ledger are preserved");
	});

	it("preserves extended fields across re-seen entries, enforces precedence, and routes single-signal fixed AI", () => {
		const prevSeen = entry({
			fp: "fpSeen",
			origin: "ai:ocr",
			deterministic: false,
			blocking: false,
			severity: "high",
			commentId: 11,
			threadId: "T_seen",
			resolvedBy: "maintainer",
			impact: "broken",
			verify: "confirmed",
			disposition: "fix",
			claim: "old claim",
			recheck: { sha: "sha0", status: "confirmed", note: "old note" },
		});
		const prevPossibly = entry({
			fp: "fpStillOpen",
			origin: "ai:ocr",
			deterministic: false,
			blocking: false,
			severity: "medium",
			commentId: 22,
			threadId: "T_open",
			status: "open",
		});
		const prevSingle = entry({
			fp: "fpSingle",
			origin: "ai:hunt",
			deterministic: false,
			blocking: false,
			severity: "high",
			commentId: 33,
			threadId: "T_single",
			status: "open",
		});
		const prevWaived = entry({
			fp: "fpWaived",
			origin: "ai:ocr",
			deterministic: false,
			blocking: false,
			severity: "high",
			status: "waived",
			waiver: { by: "lead", reason: "accepted", at: 1 },
		});

		const prevUnverified = entry({
			fp: "fpUnverified",
			origin: "ai:ocr",
			deterministic: false,
			blocking: false,
			severity: "medium",
			commentId: 44,
			threadId: "T_unv",
			status: "open",
		});

		const reseenFinding = {
			origin: { kind: "ai" as const, reviewer: "ocr" as const },
			rule: "r1",
			path: "src/a.ts",
			startLine: 10,
			endLine: 10,
			severity: "high" as const,
			title: "Bug",
			body: "Null pointer when user missing",
			blocking: false,
			meta: { verify: "confirmed" as const, trigger: "user === null" },
		};
		const placed = {
			fp: "fpSeen",
			finding: reseenFinding,
			anchor: { kind: "line" as const, path: "src/a.ts", line: 10, side: "RIGHT" as const },
		};

		const { nextLedger, fixedNow, possiblyFixed, resolveTargets, fixedNoteTargets } = reconcileLedger({
			ledger: {
				fpSeen: prevSeen,
				fpStillOpen: prevPossibly,
				fpSingle: prevSingle,
				fpWaived: prevWaived,
				fpUnverified: prevUnverified,
			},
			agg: {
				all: [placed],
				inline: [],
				summaryOnly: [],
				fixed: [],
				singleSignalFixed: ["fpSingle"],
				possiblyFixed: ["fpStillOpen"],
				hidden: 0,
			},
			headSha: "sha2",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map([
				[11, { id: "T_seen", isResolved: true, resolvedBy: "maintainer", replies: [] }],
				[33, { id: "T_single", isResolved: false, replies: [] }],
			]),
			botLogin: "bumblebee[bot]",
			recheckVerdicts: {
				// seen again > recheck fixed
				fpSeen: { status: "fixed", note: "stale recheck" },
				// recheck still_open > possiblyFixed
				fpStillOpen: { status: "still_open", note: "bug still present at line 12" },
				// single-signal high/crit AI fix stays unknown + fixedNoteTargets
				fpSingle: { status: "fixed", note: "looks guarded" },
				// waived must never be overwritten by recheckVerdicts
				fpWaived: { status: "fixed" },
				// unverified leaves status open
				fpUnverified: { status: "unverified" },
			},
		});

		// Extended fields preserved / refreshed on re-seen entry
		assert.equal(nextLedger.fpSeen?.status, "open", "seen again beats recheck fixed");
		assert.equal(nextLedger.fpSeen?.verify, "confirmed");
		assert.equal(nextLedger.fpSeen?.impact, "broken");
		assert.equal(nextLedger.fpSeen?.disposition, "fix");
		assert.equal(nextLedger.fpSeen?.resolvedBy, "maintainer");
		assert.deepEqual(nextLedger.fpSeen?.recheck, { sha: "sha0", status: "confirmed", note: "old note" });
		assert.match(nextLedger.fpSeen?.claim ?? "", /Trigger: user === null/);

		// recheck still_open beats possiblyFixed and omits from returned possiblyFixed
		assert.equal(nextLedger.fpStillOpen?.status, "open");
		assert.deepEqual(nextLedger.fpStillOpen?.recheck, {
			sha: "sha2",
			status: "confirmed",
			note: "bug still present at line 12",
		});

		// waived is untouched by recheckVerdicts; unverified leaves open untouched
		assert.equal(nextLedger.fpWaived?.status, "waived");
		assert.equal(nextLedger.fpUnverified?.status, "open");
		assert.deepEqual(nextLedger.fpUnverified?.recheck, { sha: "sha2", status: "unverified" });

		// H-A: single-signal high/crit AI stays at status "unknown" (c=0.5, NOT fixedNow), emits fixedNoteTargets
		assert.equal(fixedNow.length, 0);
		assert.deepEqual(
			possiblyFixed.map((e) => e.fp),
			["fpSingle"],
		);
		assert.equal(nextLedger.fpSingle?.status, "unknown");
		assert.deepEqual(nextLedger.fpSingle?.recheck, { sha: "sha2", status: "fixed", note: "looks guarded" });
		assert.deepEqual(resolveTargets, []);
		assert.deepEqual(fixedNoteTargets, [{ fp: "fpSingle", commentId: 33, threadId: "T_single" }]);

		// Re-running on sha3 when still single-signal must NOT emit duplicate fixedNoteTargets
		const push3 = reconcileLedger({
			ledger: nextLedger,
			agg: {
				all: [],
				inline: [],
				summaryOnly: [],
				fixed: [],
				singleSignalFixed: ["fpSingle"],
				possiblyFixed: [],
				hidden: 0,
			},
			headSha: "sha3",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map([[33, { id: "T_single", isResolved: false, replies: [] }]]),
			botLogin: "bumblebee[bot]",
			recheckVerdicts: { fpSingle: { status: "fixed" } },
		});
		assert.equal(push3.nextLedger.fpSingle?.status, "unknown");
		assert.deepEqual(push3.fixedNoteTargets, []);
		assert.deepEqual(push3.resolveTargets, []);

		// Second signal arriving on sha4 (e.g. origin re-read without re-report -> agg.fixed) promotes to fixed + resolveTargets
		const push4 = reconcileLedger({
			ledger: push3.nextLedger,
			agg: { all: [], inline: [], summaryOnly: [], fixed: ["fpSingle"], possiblyFixed: [], hidden: 0 },
			headSha: "sha4",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map([[33, { id: "T_single", isResolved: false, replies: [] }]]),
			botLogin: "bumblebee[bot]",
			recheckVerdicts: { fpSingle: { status: "fixed" } },
		});
		assert.equal(push4.nextLedger.fpSingle?.status, "fixed");
		assert.equal(push4.fixedNow.length, 1);
		assert.deepEqual(push4.resolveTargets, [{ fp: "fpSingle", commentId: 33, threadId: "T_single" }]);
	});

	it("merges relatedPaths authoritatively for reviewed paths while preserving unreviewed still-in-PR siblings", () => {
		const baseFinding = {
			origin: { kind: "ai" as const, reviewer: "precision" },
			rule: "bug",
			path: "src/a.ts",
			startLine: 1,
			endLine: 1,
			severity: "medium" as const,
			title: "Missing guard",
			body: "Add guard.",
			meta: {
				verify: "confirmed" as const,
				placement: "inline" as const,
				alsoAffected: ["src/b.ts:10", "src/c.ts:20"],
			},
		};
		const r1 = reconcileLedger({
			ledger: {},
			agg: {
				all: [{ fp: "fpP", finding: baseFinding, anchor: undefined }],
				inline: [],
				summaryOnly: [],
				fixed: [],
				possiblyFixed: [],
				hidden: 0,
			},
			headSha: "s1",
			posted: new Map([["fpP", 1]]),
			rejectedFps: new Set(),
			threadByComment: new Map(),
			botLogin: "bumblebee[bot]",
			reviewedPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts"]),
			prPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts"]),
		});
		assert.deepEqual(r1.nextLedger.fpP?.relatedPaths, ["src/b.ts", "src/c.ts"]);

		// Incremental run reviews src/a.ts and src/b.ts (b fixed, c unreviewed); b drops, c stays, reverted d wouldn't stay
		const r2Finding = { ...baseFinding, meta: { verify: "confirmed" as const, placement: "inline" as const } };
		const r2 = reconcileLedger({
			ledger: r1.nextLedger,
			agg: {
				all: [{ fp: "fpP", finding: r2Finding, anchor: undefined }],
				inline: [],
				summaryOnly: [],
				fixed: [],
				possiblyFixed: [],
				hidden: 0,
			},
			headSha: "s2",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map(),
			botLogin: "bumblebee[bot]",
			reviewedPaths: new Set(["src/a.ts", "src/b.ts"]),
			prPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts"]),
		});
		assert.deepEqual(r2.nextLedger.fpP?.relatedPaths, ["src/c.ts"]);

		// Full run reviewing all paths clears stale relatedPaths completely
		const r3 = reconcileLedger({
			ledger: r2.nextLedger,
			agg: {
				all: [{ fp: "fpP", finding: r2Finding, anchor: undefined }],
				inline: [],
				summaryOnly: [],
				fixed: [],
				possiblyFixed: [],
				hidden: 0,
			},
			headSha: "s3",
			posted: new Map(),
			rejectedFps: new Set(),
			threadByComment: new Map(),
			botLogin: "bumblebee[bot]",
			reviewedPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts"]),
			prPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts"]),
		});
		assert.equal(r3.nextLedger.fpP?.relatedPaths, undefined);
	});
});
