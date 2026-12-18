import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Finding, fingerprint } from "../src/core/finding.ts";
import type { LedgerEntry } from "../src/durable/docs.ts";
import { AnchorMap } from "../src/github/diff.ts";
import { aggregate } from "../src/review/aggregate.ts";
import { selectRecheckCandidates } from "../src/review/recheck.ts";

const SAMPLE_DIFF = [
	"diff --git a/src/a.ts b/src/a.ts",
	"--- a/src/a.ts",
	"+++ b/src/a.ts",
	"@@ -1,2 +1,10 @@",
	" const x = 1;",
	"+const a = 2;",
	"+const b = 3;",
	"+const c = 4;",
	"+const d = 5;",
	"+const e = 6;",
	"+const f = 7;",
	"+const g = 8;",
	"+const h = 9;",
	" export { x };",
].join("\n");

const anchors = AnchorMap.fromDiff(SAMPLE_DIFF);

function entry(overrides: Partial<LedgerEntry> & { fp: string }): LedgerEntry {
	return {
		origin: "scanner:opengrep",
		rule: "r1",
		path: "src/a.ts",
		startLine: 2,
		endLine: 2,
		side: "RIGHT",
		severity: "high",
		title: "Issue",
		deterministic: true,
		blocking: true,
		status: "open",
		firstSeenSha: "sha1",
		lastSeenSha: "sha1",
		commentId: 100,
		threadId: "t1",
		inSummary: false,
		waiver: null,
		suppressedBy: null,
		...overrides,
	};
}

describe("aggregate", () => {
	it("deduplicates overlapping ocr and hunt findings when consolidator did not place them (agreedBy fallback)", () => {
		const ocr: Finding = {
			origin: { kind: "ai", reviewer: "ocr" },
			rule: "bug",
			path: "src/a.ts",
			startLine: 3,
			endLine: 3,
			severity: "medium",
			category: "correctness",
			title: "Nil deref in loop",
			body: "OCR body",
			meta: { verify: "confirmed" },
		};
		const hunt: Finding = {
			origin: { kind: "ai", reviewer: "hunt" },
			rule: "bug",
			path: "src/a.ts",
			startLine: 4,
			endLine: 4,
			severity: "high",
			category: "correctness",
			title: "Null dereference on empty list",
			body: "Hunt body",
			meta: { verify: "confirmed" },
		};
		const agg = aggregate({
			findings: [ocr, hunt],
			anchors,
			ledger: {},
			minSeverity: "medium",
			completedScanners: new Set(),
			deltaPaths: new Set(["src/a.ts"]),
			reranOrigins: new Set(["ai:ocr", "ai:hunt"]),
		});
		assert.equal(agg.inline.length, 1);
		const winner = agg.inline[0]!.members[0]!.finding;
		assert.equal(winner.severity, "high");
		assert.deepEqual(new Set(winner.meta?.agreedBy as string[]), new Set(["ocr", "hunt"]));
	});

	it("respects consolidator placements (inline, summary, merged) and hides preexisting/refuted/below-min", () => {
		const inlineF: Finding = {
			origin: { kind: "ai", reviewer: "ocr" },
			rule: "r1",
			path: "src/a.ts",
			startLine: 2,
			endLine: 2,
			severity: "low",
			title: "Promoted inline",
			body: "b",
			meta: { verify: "confirmed", placement: "inline", rank: 1 },
		};
		const summaryF: Finding = {
			origin: { kind: "ai", reviewer: "ocr" },
			rule: "r2",
			path: "src/a.ts",
			startLine: 3,
			endLine: 3,
			severity: "high",
			title: "Demoted to summary",
			body: "b",
			meta: { verify: "confirmed", placement: "summary" },
		};
		const mergedF: Finding = {
			origin: { kind: "ai", reviewer: "hunt" },
			rule: "r3",
			path: "src/a.ts",
			startLine: 4,
			endLine: 4,
			severity: "high",
			title: "Merged away",
			body: "b",
			meta: { verify: "confirmed", placement: "merged" },
		};
		const preF: Finding = {
			origin: { kind: "scanner", tool: "opengrep" },
			rule: "r4",
			path: "src/a.ts",
			startLine: 5,
			endLine: 5,
			severity: "high",
			title: "Preexisting",
			body: "b",
			meta: { preexisting: true },
		};
		const unanchored: Finding = {
			origin: { kind: "ai", reviewer: "hunt" },
			rule: "r5",
			path: "src/other.ts",
			startLine: 1,
			endLine: 1,
			severity: "high",
			title: "Outside diff",
			body: "b",
			meta: { verify: "confirmed", placement: "inline" },
		};
		const agg = aggregate({
			findings: [inlineF, summaryF, mergedF, preF, unanchored],
			anchors,
			ledger: {},
			minSeverity: "medium",
			completedScanners: new Set(["opengrep"]),
			deltaPaths: new Set(["src/a.ts"]),
			reranOrigins: new Set(["ai:ocr", "ai:hunt"]),
		});
		assert.deepEqual(
			agg.inline.map((g) => g.members[0]!.fp),
			[fingerprint(inlineF)],
		);
		assert.deepEqual(
			agg.summaryOnly.map((p) => p.fp),
			[fingerprint(unanchored)],
		);
		assert.equal(agg.hidden, 3);
	});

	it("marks missing findings fixed or possiblyFixed according to coverage and reread", () => {
		const agg = aggregate({
			findings: [],
			anchors,
			ledger: {
				fpScanFixed: entry({ fp: "fpScanFixed", origin: "scanner:opengrep", path: "src/a.ts", deterministic: true }),
				fpScanUncovered: entry({
					fp: "fpScanUncovered",
					origin: "scanner:opengrep",
					path: "src/b.ts",
					deterministic: true,
				}),
				fpAiReread: entry({
					fp: "fpAiReread",
					origin: "ai:ocr",
					path: "src/a.ts",
					deterministic: false,
					blocking: false,
				}),
				fpAiNotReread: entry({
					fp: "fpAiNotReread",
					origin: "ai:ocr",
					path: "src/b.ts",
					deterministic: false,
					blocking: false,
				}),
				fpAiReverted: entry({
					fp: "fpAiReverted",
					origin: "ai:hunt",
					path: "src/gone.ts",
					deterministic: false,
					blocking: false,
				}),
			},
			minSeverity: "medium",
			completedScanners: new Set(["opengrep"]),
			scannerCoverage: new Map([["opengrep", new Set(["src/a.ts"])]]),
			deltaPaths: new Set(["src/a.ts"]),
			prPaths: new Set(["src/a.ts", "src/b.ts"]),
			reranOrigins: new Set(["ai:ocr"]),
			reread: { "ai:ocr": ["src/a.ts"] },
		});
		assert.deepEqual(new Set(agg.fixed), new Set(["fpScanFixed", "fpAiReverted"]));
		assert.deepEqual(agg.possiblyFixed, ["fpAiReread"]);
	});

	it("applies recheckVerdicts (fixed on unknown, still_open blocks possiblyFixed, singleSignalFixed for high/crit AI)", () => {
		const agg = aggregate({
			findings: [],
			anchors,
			ledger: {
				fpUnknownFixed: entry({
					fp: "fpUnknownFixed",
					origin: "ai:ocr",
					path: "src/b.ts",
					deterministic: false,
					blocking: false,
					severity: "medium",
					status: "unknown",
				}),
				fpStillOpen: entry({
					fp: "fpStillOpen",
					origin: "ai:ocr",
					path: "src/a.ts",
					deterministic: false,
					blocking: false,
					severity: "medium",
					status: "open",
				}),
				fpHighOneSignal: entry({
					fp: "fpHighOneSignal",
					origin: "ai:hunt",
					path: "src/c.ts",
					deterministic: false,
					blocking: false,
					severity: "high",
					status: "open",
				}),
				fpHighTwoSignal: entry({
					fp: "fpHighTwoSignal",
					origin: "ai:ocr",
					path: "src/d.ts",
					deterministic: false,
					blocking: false,
					severity: "high",
					status: "open",
				}),
				fpUnverified: entry({
					fp: "fpUnverified",
					origin: "ai:ocr",
					path: "src/e.ts",
					deterministic: false,
					blocking: false,
					severity: "medium",
					status: "open",
				}),
			},
			minSeverity: "medium",
			completedScanners: new Set(),
			scannerCoverage: new Map(),
			deltaPaths: new Set(["src/a.ts", "src/c.ts", "src/d.ts"]),
			prPaths: new Set(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"]),
			reranOrigins: new Set(["ai:ocr"]),
			reread: { "ai:ocr": ["src/a.ts", "src/d.ts"] },
			recheckVerdicts: {
				fpUnknownFixed: { status: "fixed" },
				fpStillOpen: { status: "still_open" },
				fpHighOneSignal: { status: "fixed" },
				fpHighTwoSignal: { status: "fixed" },
				fpUnverified: { status: "unverified" },
			},
		});

		assert.ok(agg.fixed.includes("fpUnknownFixed"), "verified fixed on unknown medium moves to fixed");
		assert.ok(
			!agg.possiblyFixed.includes("fpStillOpen"),
			"still_open prevents possiblyFixed even when re-read without re-report",
		);
		assert.ok(
			!agg.fixed.includes("fpHighOneSignal"),
			"H-A: high/crit AI with only recheck fixed and no origin re-read must NOT enter agg.fixed",
		);
		assert.ok(
			agg.singleSignalFixed?.includes("fpHighOneSignal"),
			"H-A: high/crit AI single-signal fixed goes to singleSignalFixed",
		);
		assert.ok(
			agg.fixed.includes("fpHighTwoSignal") && !agg.singleSignalFixed?.includes("fpHighTwoSignal"),
			"two-signal high AI (recheck fixed + origin re-read) promotes cleanly to agg.fixed",
		);
		assert.ok(
			!agg.fixed.includes("fpUnverified") &&
				!agg.possiblyFixed.includes("fpUnverified") &&
				!agg.singleSignalFixed?.includes("fpUnverified"),
			"unverified recheck leaves open finding unchanged",
		);
	});

	it("keeps consolidated cross-file findings alive when primary path is reverted while a sibling remains", () => {
		const pattern = entry({
			fp: "fpPattern",
			origin: "ai:ocr",
			path: "src/reverted.ts",
			relatedPaths: ["src/sibling.ts"],
			deterministic: false,
			blocking: false,
			severity: "high",
			status: "open",
		});
		const agg = aggregate({
			findings: [],
			anchors,
			ledger: { fpPattern: pattern },
			minSeverity: "medium",
			completedScanners: new Set(),
			deltaPaths: new Set(["src/sibling.ts"]),
			prPaths: new Set(["src/sibling.ts"]),
			reranOrigins: new Set(),
			reread: {},
			recheckVerdicts: { fpPattern: { status: "fixed" } },
		});
		// Not marked gone because sibling is still in PR; without origin re-read of sibling, stays singleSignalFixed
		assert.ok(!agg.fixed.includes("fpPattern"));
		assert.ok(agg.singleSignalFixed?.includes("fpPattern"));

		// selectRecheckCandidates still includes it when sibling is touched even though primary is reverted
		const cands = selectRecheckCandidates({
			ledger: { fpPattern: pattern },
			headSha: "head2",
			deltaPaths: new Set(["src/sibling.ts"]),
			prPaths: new Set(["src/sibling.ts"]),
			revertedPaths: new Set(["src/reverted.ts"]),
			stage1Findings: [],
			threadByComment: new Map(),
			writerLogins: new Set(),
		});
		assert.deepEqual(
			cands.map((c) => c.fp),
			["fpPattern"],
		);

		// Deterministic check:* findings must also require every live path to be re-scanned before marking fixed
		const detCheck = entry({
			fp: "fpCheck",
			origin: "check:no-eval",
			path: "src/a.ts",
			relatedPaths: ["src/sibling.ts"],
			deterministic: true,
			blocking: false,
			severity: "low",
			status: "open",
		});
		const lowFinding: Finding = {
			origin: { kind: "check", check: "no-eval", deterministic: true },
			rule: "no-eval",
			path: "src/a.ts",
			startLine: 1,
			endLine: 1,
			severity: "low",
			title: "Avoid eval",
			body: "Don't call eval.",
			blocking: false,
		};
		const lowFp = fingerprint(lowFinding);
		const aggCheck = aggregate({
			findings: [lowFinding],
			anchors,
			ledger: {
				fpCheck: detCheck,
				[lowFp]: entry({
					fp: lowFp,
					origin: "check:no-eval",
					path: "src/a.ts",
					deterministic: true,
					blocking: false,
					severity: "low",
					status: "open",
					commentId: -1,
				}),
			},
			minSeverity: "medium",
			completedScanners: new Set(),
			deltaPaths: new Set(["src/a.ts"]),
			prPaths: new Set(["src/a.ts", "src/sibling.ts"]),
			reranOrigins: new Set(["check:no-eval"]),
			checkCoverage: new Map([["check:no-eval", new Set(["src/a.ts"])]]),
		});
		assert.ok(!aggCheck.fixed.includes("fpCheck"), "sibling not yet scanned: must stay open");
		assert.deepEqual(
			aggCheck.alreadyShown?.map((p) => p.fp),
			[lowFp],
		);
	});
});
