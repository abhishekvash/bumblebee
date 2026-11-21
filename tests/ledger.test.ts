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
});
