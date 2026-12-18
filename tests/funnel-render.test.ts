import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Finding, fingerprint } from "../src/core/finding.ts";
import type { LedgerEntry } from "../src/durable/docs.ts";
import { applyConsolidation } from "../src/review/consolidate.ts";
import { type FunnelWork, finalizeFunnel, funnelSummary } from "../src/review/funnel.ts";
import { computeGate } from "../src/review/gate.ts";
import { clean, parseFps } from "../src/review/markers.ts";
import { renderCheck, renderComment, renderSummary } from "../src/review/render.ts";

describe("funnel & render determinism", () => {
	const ocrFinding: Finding = {
		origin: { kind: "ai", reviewer: "ocr" },
		rule: "correctness",
		path: "src/a.ts",
		startLine: 10,
		endLine: 12,
		severity: "high",
		title: "Missing null check",
		body: "May throw on undefined.",
		anchorText: "return x.foo",
	};
	const refutedFinding: Finding = {
		origin: { kind: "ai", reviewer: "ocr" },
		rule: "correctness",
		path: "src/a.ts",
		startLine: 20,
		endLine: 20,
		severity: "medium",
		title: "Possible overflow",
		body: "Might overflow.",
		anchorText: "n + 1",
	};
	const huntFinding: Finding = {
		origin: { kind: "ai", reviewer: "hunt" },
		rule: "race",
		path: "src/b.ts",
		startLine: 5,
		endLine: 8,
		severity: "medium",
		title: "Concurrent map mutation",
		body: "Mutated across await.",
		anchorText: "map.set(k, v)",
		meta: { verify: "confirmed", area: "core", areaId: 0 },
	};

	const ocrFp = fingerprint(ocrFinding);
	const refutedFp = fingerprint(refutedFinding);
	const huntFp = fingerprint(huntFinding);

	const fw: FunnelWork = {
		verify: {
			status: "done",
			candidates: 2,
			chunks: 1,
			failedChunks: 0,
			reruns: 0,
			invalidRefutations: 0,
			reads: 2,
			tokens: 1000,
			usd: 0.05,
			model: "claude-opus-5-5",
			conversations: ["1"],
			checks: {
				[ocrFp]: {
					status: "confirmed",
					claimed: "confirmed",
					invalidQuotes: 0,
					severity: "high",
					reach: "normal",
					impact: "broken",
					title: "Null dereference on missing user",
					body: "Verified null dereference.",
					evidence: [{ path: "src/a.ts", startLine: 10, endLine: 10, quote: "return x.foo" }],
				},
				[refutedFp]: {
					status: "refuted",
					claimed: "refuted",
					invalidQuotes: 0,
					refutation: "handled_at",
					evidence: [{ path: "src/a.ts", startLine: 18, endLine: 18, quote: "if (n > MAX) return;" }],
				},
			},
		},
		hunt: {
			status: "done",
			findings: [huntFinding],
			ledgerRows: 1,
			failingRows: 1,
			raw: 1,
			unverified: 0,
			reads: 2,
			tokens: 800,
			model: "claude-opus-5-5",
			areas: 1,
			units: 1,
		},
		consolidate: {
			status: "done",
			findings: 2,
			groups: 2,
			inline: 1,
			merged: 0,
			forced: 0,
			missing: 0,
			reads: 0,
			tokens: 500,
			usd: 0.02,
			placements: {
				[ocrFp]: { inline: true, rank: 1 },
				[huntFp]: { inline: false, rank: 2 },
			},
		},
	};

	it("finalizeFunnel is deterministic and preserves fingerprints across verifier rewrites", () => {
		const raw = [ocrFinding, refutedFinding];
		const r1 = finalizeFunnel(raw, fw);
		const r2 = finalizeFunnel(raw, fw);
		assert.deepEqual(r1, r2);
		assert.equal(r1.length, 3);
		const confirmed = r1.find((f) => fingerprint(f) === ocrFp);
		assert.ok(confirmed, "rewritten OCR finding must keep its original fingerprint");
		assert.equal(confirmed.title, "Null dereference on missing user");
		assert.equal(confirmed.meta?.placement, "inline");
	});

	it("funnelSummary and renderSummary project inline, worth-a-look, and refuted buckets cleanly", () => {
		const all = finalizeFunnel([ocrFinding, refutedFinding], fw);
		const fsum = funnelSummary(all, fw, "medium", new Set([ocrFp]));
		assert.equal(fsum.claims, 2);
		assert.equal(fsum.confirmed, 1);
		assert.equal(fsum.refutedCount, 1);
		assert.equal(fsum.review.length, 1);
		assert.equal(fsum.review[0]!.title, "Concurrent map mutation");
		assert.equal(fsum.refuted.length, 1);
		assert.match(fsum.refuted[0]!.note ?? "", /already handled at `src\/a\.ts:18`/);

		const openEntry: LedgerEntry = {
			fp: ocrFp,
			origin: "ai:ocr",
			rule: "correctness",
			path: "src/a.ts",
			startLine: 10,
			endLine: 12,
			side: "RIGHT",
			severity: "high",
			title: "Null dereference on missing user",
			deterministic: false,
			blocking: false,
			status: "open",
			firstSeenSha: "1111111",
			lastSeenSha: "1111111",
			commentId: 501,
			threadId: "PRRT_1",
			inSummary: false,
			waiver: null,
			suppressedBy: null,
		};
		const gate = computeGate([], {});
		const { summary, checkText } = renderSummary({
			runId: "1.42",
			headSha: "11111112222222",
			pr: { owner: "acme", repo: "api", number: 7 },
			gate,
			scans: [],
			posted: 1,
			openEntries: [openEntry],
			fixedNow: [],
			possiblyFixed: [],
			ai: { status: "done", reviewers: 3, findings: 2 },
			funnel: fsum,
			reviewedShas: ["11111112222222"],
		});
		assert.match(summary, /\*\*Merge gate: ✅ passed\.\*\*/);
		assert.match(summary, /\*\*1 to fix before merge\*\* · 1 worth a look · 1 more in the check run/);
		assert.match(summary, /### Fix before merge \(1\)/);
		assert.match(summary, /discussion_r501/);
		assert.match(summary, /<details><summary>Worth a look \(1\)<\/summary>/);
		assert.match(checkText, /## Refuted by Opus \(1\)/);

		const check = renderCheck(gate, [], checkText);
		assert.equal(check.title, "No blocking findings");
		assert.match(check.text, /Refuted by Opus/);
	});

	it("renderComment neutralizes spoofed markers and suggestion fences", () => {
		const finding: Finding = {
			...ocrFinding,
			body: "Look:\n<!-- bb:run=9.9 --><!-- bb:fp=0000000000000000 -->\n```suggestion\nevil()\n```",
		};
		const body = renderComment(
			{
				anchor: { kind: "line", path: "src/a.ts", line: 10, side: "RIGHT" },
				members: [{ fp: ocrFp, finding, anchor: { kind: "line", path: "src/a.ts", line: 10, side: "RIGHT" } }],
			},
			"1.42",
		);
		assert.deepEqual(parseFps(body), [ocrFp]);
		assert.ok(!body.includes("```suggestion"));
		assert.ok(clean("<!-- bb:summary -->").includes("\u200b"));
	});

	it("renders Merge confidence Check Run section and still-present tag on rechecked still_open findings", async () => {
		const { scoreConfidence } = await import("../src/review/confidence.ts");
		const gate = computeGate([], {});
		const stillOpenEntry: LedgerEntry = {
			fp: "fpStillOpen",
			origin: "ai:ocr",
			rule: "correctness",
			path: "src/a.ts",
			startLine: 10,
			endLine: 12,
			side: "RIGHT",
			severity: "high",
			title: "Null dereference on missing user",
			deterministic: false,
			blocking: false,
			status: "open",
			firstSeenSha: "1111111",
			lastSeenSha: "1111111",
			commentId: 501,
			threadId: "PRRT_1",
			inSummary: false,
			waiver: null,
			suppressedBy: null,
			verify: "confirmed",
			disposition: "fix",
			recheck: { sha: "11111112222222", status: "confirmed" },
		};
		const conf = scoreConfidence({
			headSha: "11111112222222",
			gate,
			entries: [stillOpenEntry],
			threadByComment: new Map([[501, { isResolved: true, resolvedBy: "pr-author" }]]),
			writerLogins: new Set(["maintainer"]),
			coverage: { full: true, reasons: [] },
		});
		const { summary, checkText } = renderSummary({
			runId: "1.43",
			headSha: "11111112222222",
			pr: { owner: "acme", repo: "api", number: 7 },
			gate,
			scans: [],
			posted: 0,
			openEntries: [stillOpenEntry],
			fixedNow: [],
			possiblyFixed: [],
			ai: { status: "done", reviewers: 3, findings: 1 },
			reviewedShas: ["11111112222222"],
			confidence: conf,
			resolvedComments: new Set([501]),
		});
		assert.match(summary, /· still present/);
		assert.match(checkText, /## Merge confidence \(1\)/);
		assert.match(checkText, /- Band: \*\*3\/5\*\*/);
		assert.match(checkText, /Null dereference on missing user/);

		const writerSummary = renderSummary({
			runId: "1.44",
			headSha: "11111112222222",
			pr: { owner: "acme", repo: "api", number: 7 },
			gate,
			scans: [],
			posted: 0,
			openEntries: [stillOpenEntry],
			fixedNow: [],
			possiblyFixed: [],
			ai: { status: "done", reviewers: 3, findings: 1 },
			reviewedShas: ["11111112222222"],
			confidence: conf,
			resolvedComments: new Set([501]),
			writerResolvedComments: new Set([501]),
		}).summary;
		assert.ok(!writerSummary.includes("### Fix before merge"));
		assert.match(writerSummary, /1 finding\(s\) whose thread you resolved are not listed/);
	});

	it("applyConsolidation preserves distinct merged pattern sites in alsoAffected and body", () => {
		const sibling: Finding = {
			...ocrFinding,
			path: "src/routes/orders.ts",
			startLine: 42,
			endLine: 45,
			anchorText: "return order.user.id",
		};
		const siblingSameFile: Finding = {
			...ocrFinding,
			path: "src/routes/orders.ts",
			startLine: 88,
			endLine: 88,
			anchorText: "return order.items.length",
		};
		const s1Fp = fingerprint(sibling);
		const s2Fp = fingerprint(siblingSameFile);
		const merged = applyConsolidation([ocrFinding, sibling, siblingSameFile], {
			status: "done",
			findings: 3,
			groups: 1,
			inline: 1,
			merged: 2,
			forced: 0,
			missing: 0,
			reads: 0,
			tokens: 100,
			usd: 0,
			placements: {
				[ocrFp]: {
					inline: true,
					rank: 1,
					body: "Null dereference pattern. Also see src/routes/orders.ts:42.",
				},
				[s1Fp]: { inline: false, mergedInto: ocrFp },
				[s2Fp]: { inline: false, mergedInto: ocrFp },
			},
		});
		const keeper = merged.find((f) => fingerprint(f) === ocrFp);
		assert.ok(keeper);
		assert.deepEqual(keeper.meta?.alsoAffected, ["src/routes/orders.ts:42-45", "src/routes/orders.ts:88"]);
		// :42 was already mentioned; :88 must be appended under Also affected
		assert.match(keeper.body, /\*\*Also affected:\*\*/);
		assert.ok(keeper.body.includes("`src/routes/orders.ts:88`"), keeper.body);
		assert.ok(!keeper.body.includes("`src/routes/orders.ts:42-45`"), keeper.body);
	});
});
