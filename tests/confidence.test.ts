import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LedgerEntry } from "../src/durable/docs.ts";
import { parseCodeowners } from "../src/review/codeowners.ts";
import { deterministicHumanReview, scoreConfidence } from "../src/review/confidence.ts";
import { computeGate } from "../src/review/gate.ts";

function entry(overrides: Partial<LedgerEntry> & { fp: string }): LedgerEntry {
	return {
		origin: "ai:ocr",
		rule: "correctness",
		path: "src/a.ts",
		startLine: 10,
		endLine: 12,
		side: "RIGHT",
		severity: "medium",
		title: "Finding",
		deterministic: false,
		blocking: false,
		status: "open",
		firstSeenSha: "sha1",
		lastSeenSha: "sha1",
		commentId: 101,
		threadId: "T1",
		inSummary: false,
		waiver: null,
		suppressedBy: null,
		verify: "confirmed",
		disposition: "fix",
		...overrides,
	};
}

const passGate = computeGate([], {});
const fullCov = { full: true, reasons: [] };

describe("merge confidence score & deterministic human-review triggers", () => {
	it("computes bands 5 down to 1 cleanly (including multi-critical/high 1/5 and incomplete scanner headline)", () => {
		// 5/5 clean
		const b5 = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [entry({ fp: "low", severity: "low" })],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b5.band, 5);

		// 4/5 medium open
		const b4 = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [entry({ fp: "m1", severity: "medium" })],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b4.band, 4);

		// 3/5 one high open
		const b3 = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [entry({ fp: "h1", severity: "high" })],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b3.band, 3);

		// 2/5 two highs open
		const b2 = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [
				entry({ fp: "h1", severity: "high", startLine: 10 }),
				entry({ fp: "h2", severity: "high", startLine: 30 }),
			],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b2.band, 2);

		// 1/5 severe multi-critical (even without static scanner failure)
		const b1Crit = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [
				entry({ fp: "c1", severity: "critical", startLine: 10 }),
				entry({ fp: "c2", severity: "critical", startLine: 40 }),
			],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b1Crit.band, 1);

		// 1/5 incomplete scanner uses scanner headline (L1)
		const b1Scan = scoreConfidence({
			headSha: "h1",
			gate: computeGate(
				[{ scanner: "betterleaks", completion: "tool_failed", security: true, durationMs: 1, findings: [] }],
				{},
			),
			entries: [],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(b1Scan.band, 1);
		assert.match(b1Scan.headline, /scanner incomplete/i);
	});

	it("collapses reworded overlapping AI duplicates so one bug isn't double-counted (H3)", () => {
		const oldUnknown = entry({
			fp: "old",
			origin: "ai:ocr",
			severity: "high",
			status: "unknown",
			startLine: 10,
			endLine: 12,
			title: "Missing null check",
			// reported by an earlier run; the reworded one below by the latest
			lastSeenSha: "sha0",
		});
		const newOpen = entry({
			fp: "new",
			origin: "ai:hunt",
			severity: "high",
			status: "open",
			startLine: 11,
			endLine: 13,
			title: "Possible null dereference on user object",
		});
		const res = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [oldUnknown, newOpen],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		// Combined W(high) = 1.0 (not 1.5), so band is 3 rather than 2
		assert.equal(res.weights.high, 1);
		assert.equal(res.band, 3);

		// H-B: Zero-weight cleared entries (waived, writer-resolved) never absorb nearby live bugs;
		// within a live cluster, keep highest weight * tierValue (e.g. live high 1.0 beats author-resolved critical 0.5).
		const waivedCrit = entry({
			fp: "wc",
			origin: "ai:ocr",
			severity: "critical",
			status: "waived",
			startLine: 10,
			endLine: 12,
		});
		const liveHigh = entry({ fp: "lh", origin: "ai:hunt", severity: "high", startLine: 12, endLine: 14 });
		const resWaived = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [waivedCrit, liveHigh],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(resWaived.weights.high, 1);
		assert.equal(resWaived.band, 3, "waived critical must not mask live high at nearby lines");

		const writerResolvedHigh = entry({
			fp: "wrh",
			origin: "ai:ocr",
			severity: "high",
			commentId: 301,
			startLine: 20,
			endLine: 22,
		});
		const liveMed = entry({ fp: "lm", origin: "ai:hunt", severity: "medium", startLine: 21, endLine: 23 });
		const resWriter = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [writerResolvedHigh, liveMed],
			threadByComment: new Map([[301, { isResolved: true, resolvedBy: "maintainer" }]]),
			writerLogins: new Set(["maintainer"]),
			coverage: fullCov,
		});
		assert.equal(resWriter.weights.medium, 1);
		assert.equal(resWriter.band, 4, "writer-resolved high must not mask live medium at nearby lines");

		// Author-resolved critical (1*0.5, weight*tier = 1.5) vs confirmed high (1*1.0, weight*tier = 2.0):
		// high wins cluster (weight=1.0), plus second open high at line 60 -> W(high)=2.0 -> band 2.
		const authorCrit = entry({
			fp: "ac",
			origin: "ai:ocr",
			severity: "critical",
			commentId: 302,
			startLine: 40,
			endLine: 42,
		});
		const liveHighNearCrit = entry({ fp: "lhc", origin: "ai:hunt", severity: "high", startLine: 41, endLine: 43 });
		const secondHigh = entry({ fp: "sh", origin: "ai:hunt", severity: "high", startLine: 60, endLine: 62 });
		const resTierWeight = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [authorCrit, liveHighNearCrit, secondHigh],
			threadByComment: new Map([[302, { isResolved: true, resolvedBy: "pr-author" }]]),
			writerLogins: new Set(["maintainer"]),
			coverage: fullCov,
		});
		assert.equal(resTierWeight.weights.high, 2);
		assert.equal(resTierWeight.band, 2);
	});

	it("keeps single-signal fixed high/critical AI at unknown (c=0.5, band <=3) instead of 5/5 (H-A)", () => {
		const res = scoreConfidence({
			headSha: "h2",
			gate: passGate,
			entries: [
				entry({
					fp: "ssf",
					origin: "ai:hunt",
					severity: "high",
					status: "unknown",
					recheck: { sha: "h2", status: "fixed" },
				}),
			],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(res.weights.high, 0.5);
		assert.equal(res.band, 3);
	});

	it("counts confirmed medium+ findings placed in summary/worth (e.g. maxInline overflow, H4)", () => {
		const res = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [
				entry({
					fp: "worthHigh",
					severity: "high",
					disposition: "worth",
					verify: "confirmed",
					commentId: null,
					inSummary: false,
				}),
			],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: fullCov,
		});
		assert.equal(res.weights.high, 1);
		assert.equal(res.band, 3);
	});

	it("keeps non-author writer resolution at c=0 even with still_open, while recheck overrides author resolution (H7)", () => {
		const eWriter = entry({
			fp: "fw",
			severity: "high",
			commentId: 201,
			recheck: { sha: "h2", status: "confirmed" },
		});
		const eAuthor = entry({
			fp: "fa",
			severity: "medium",
			commentId: 202,
			startLine: 40,
			endLine: 40,
			recheck: { sha: "h2", status: "confirmed" },
		});
		const threads = new Map([
			[201, { isResolved: true, resolvedBy: "maintainer" }],
			[202, { isResolved: true, resolvedBy: "author" }],
		]);
		const res = scoreConfidence({
			headSha: "h2",
			gate: passGate,
			entries: [eWriter, eAuthor],
			threadByComment: threads,
			writerLogins: new Set(["maintainer"]),
			coverage: fullCov,
		});
		assert.equal(res.weights.high, 0);
		assert.equal(res.weights.medium, 1);
		assert.equal(res.band, 4);
	});

	it("caps score at 3 when coverage is incomplete and raises deterministic human-review triggers", () => {
		const res = scoreConfidence({
			headSha: "h1",
			gate: passGate,
			entries: [],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: { full: false, reasons: ["AI review skipped for bot PR"] },
		});
		assert.equal(res.rawBand, 5);
		assert.equal(res.band, 3);
		assert.equal(res.cappedByCoverage, true);
		assert.match(res.reason, /bot PR/);

		const rules = parseCodeowners("* @org/all\nsrc/billing/** @org/payments\n");
		const triggers = deterministicHumanReview({
			changedPaths: [".github/workflows/ci.yml", "src/auth/login.ts", "src/billing/charge.ts", "src/plain.ts"],
			coverage: { full: true, reasons: [] },
			humanPaths: ["**/auth/**"],
			respectCodeowners: true,
			codeownerRules: rules,
		});
		assert.equal(triggers.length, 3);
		assert.equal(triggers[0]?.kind, "policy_path");
		assert.deepEqual(triggers[0]?.paths, [".github/workflows/ci.yml"]);
		assert.equal(triggers[1]?.kind, "human_path");
		assert.deepEqual(triggers[1]?.paths, ["src/auth/login.ts"]);
		assert.equal(triggers[2]?.kind, "codeowners");
		assert.equal(triggers[2]?.label, "Code owners (`@org/payments`)");
		assert.deepEqual(triggers[2]?.paths, ["src/billing/charge.ts"]);

		// Empty when nothing matches
		assert.deepEqual(
			deterministicHumanReview({
				changedPaths: ["src/plain.ts"],
				coverage: fullCov,
				humanPaths: ["**/auth/**"],
				respectCodeowners: true,
				codeownerRules: rules,
			}),
			[],
		);
	});
});
