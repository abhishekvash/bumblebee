import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSubagentDone } from "../src/agents/subagent.ts";
import { extLabel } from "../src/core/files.ts";
import type { Finding } from "../src/core/finding.ts";
import type { LedgerEntry } from "../src/durable/docs.ts";
import { AnchorMap } from "../src/github/diff.ts";
import { humanLog, progressLine } from "../src/local/progress-view.ts";
import { fileKinds } from "../src/local/review.ts";
import { aggregate } from "../src/review/aggregate.ts";
import { countsTowardMerge, scoreConfidence } from "../src/review/confidence.ts";
import { planCoverage } from "../src/review/coverage.ts";
import { computeGate } from "../src/review/gate.ts";
import { planBatches, splitBatch } from "../src/review/hunt.ts";
import { estimate, readableFiles } from "../src/review/plan.ts";
import type { ProgressSnapshot } from "../src/review/progress.ts";
import { ownerMention, plainText } from "../src/review/render.ts";
import { reviewTopics } from "../src/review/topics.ts";

function entry(o: Partial<LedgerEntry> & { fp: string }): LedgerEntry {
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
		firstSeenSha: "head",
		lastSeenSha: "head",
		commentId: 101,
		threadId: "T1",
		inSummary: false,
		waiver: null,
		suppressedBy: null,
		verify: "confirmed",
		disposition: "fix",
		...o,
	};
}
const score = (entries: LedgerEntry[]) =>
	scoreConfidence({
		headSha: "head",
		gate: computeGate([], {}),
		entries,
		threadByComment: new Map(),
		writerLogins: new Set(),
		coverage: { full: true, reasons: [] },
	});

describe("the score and 'Fix before merge' agree", () => {
	it("never counts a low, even one placed to be fixed: 5/5 means nothing to fix", () => {
		const low = entry({ fp: "low", severity: "low" });
		assert.equal(countsTowardMerge(low), false);
		assert.equal(score([low]).band, 5);
	});

	it("counts a demoted medium (worth a look) no more, a demoted high still", () => {
		assert.equal(countsTowardMerge(entry({ fp: "m", disposition: "worth", commentId: null })), false);
		assert.equal(countsTowardMerge(entry({ fp: "h", severity: "high", disposition: "worth", commentId: null })), true);
	});

	it("counts two distinct findings of one run on neighbouring lines as two (as both are listed)", () => {
		const c = score([
			entry({ fp: "a", startLine: 34, endLine: 36 }),
			entry({ fp: "b", startLine: 35, endLine: 35, commentId: 102 }),
		]);
		assert.equal(c.counted.length, 2);
		assert.match(c.reason, /^2 open medium/);
	});

	it("keeps counting one run's distinct findings as two after a later push", () => {
		const c = score([
			entry({ fp: "a", startLine: 34, endLine: 36, lastSeenSha: "earlier" }),
			entry({ fp: "b", startLine: 35, endLine: 35, commentId: 102, lastSeenSha: "earlier" }),
		]);
		assert.equal(c.counted.length, 2);
	});

	it("collapses a reworded re-report from an earlier run at the same commit", () => {
		const c = scoreConfidence({
			headSha: "head",
			gate: computeGate([], {}),
			entries: [
				entry({ fp: "old", startLine: 34, endLine: 36 }),
				entry({ fp: "new", startLine: 35, endLine: 35, commentId: 102 }),
			],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: { full: true, reasons: [] },
			seenThisRun: new Set(["new"]),
		});
		assert.equal(c.counted.length, 1);
	});

	it("still counts a reworded re-report from an earlier push once", () => {
		const c = score([
			entry({ fp: "old", startLine: 34, endLine: 36, lastSeenSha: "earlier" }),
			entry({ fp: "new", startLine: 35, endLine: 35, commentId: 102 }),
		]);
		assert.equal(c.counted.length, 1);
	});
});

describe("a duplicate the consolidator didn't get to merge", () => {
	it("goes to the ledger as merged, so one bug isn't scored twice", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1 +1,6 @@",
			" x",
			"+a",
			"+b",
			"+c",
			"+d",
			"+e",
		].join("\n");
		const bug = (reviewer: string, line: number, title: string): Finding => ({
			origin: { kind: "ai", reviewer },
			rule: "bug",
			path: "src/a.ts",
			startLine: line,
			endLine: line,
			severity: "high",
			category: "correctness",
			title,
			body: "",
			meta: { verify: "confirmed" },
		});
		const agg = aggregate({
			findings: [bug("ocr", 3, "Nil deref in loop"), bug("hunt", 4, "Null dereference on empty list")],
			anchors: AnchorMap.fromDiff(diff),
			ledger: {},
			minSeverity: "medium",
			completedScanners: new Set(),
			deltaPaths: new Set(["src/a.ts"]),
			reranOrigins: new Set(["ai:ocr", "ai:hunt"]),
		});
		const placements = agg.all.map((p) => p.finding.meta?.placement ?? "shown");
		assert.deepEqual(placements.sort(), ["merged", "shown"]);
	});
});

describe("hunter batches", () => {
	const code = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
	const images = Array.from({ length: 144 }, (_, i) => `public/art/${i}.webp`);
	it("cap the files to read per conversation; images ride along without taking a place", () => {
		const groups = planBatches([...code, ...images], 12);
		assert.deepEqual(
			groups.map((g) => g.filter((p) => p.endsWith(".ts")).length),
			[12, 12, 6],
		);
		assert.equal(groups[0]?.filter((p) => p.endsWith(".webp")).length, 144);
		assert.equal(planBatches(["a.ts", ...images], 12).length, 1);
	});

	it("split a batch that ran out of turns by its code files, never into an image-only half", () => {
		const [first, second] = splitBatch([...code.slice(0, 12), ...images]);
		assert.equal(first?.filter((p) => p.endsWith(".ts")).length, 6);
		assert.equal(second?.length, 6);
		assert.ok(second?.every((p) => p.endsWith(".ts")));
		assert.deepEqual(splitBatch(["a.ts", ...images]), []);
	});

	it("a unit read in batches, one of which failed: only that batch's files are unread", () => {
		const plan = {
			units: [{ area: 0, part: 0, of: 1, paths: ["a.ts", "b.ts", "c.ts"], chars: 10, source: true }],
			areas: [{ name: "src", paths: ["a.ts", "b.ts", "c.ts"], aux: false }],
			carried: [],
		} as unknown as Parameters<typeof planCoverage>[0]["plan"];
		const cov = planCoverage({
			plan,
			aiOn: true,
			refused: false,
			hunt: { state: { kind: "ran" }, reads: { 0: { failed: "src, batch 2 of 2: turn_limit", unread: ["c.ts"] } } },
			design: { state: { kind: "off", why: "" } },
			checks: [],
			ocr: null,
		});
		assert.deepEqual(cov.reread["ai:hunt"], ["a.ts", "b.ts"]);
		assert.deepEqual(cov.gaps.find((g) => g.stage === "Opus hunter")?.paths, ["c.ts"]);
	});
});

describe("what the report says about files", () => {
	it("splits the changed files the way OCR sees them, so its count adds up", () => {
		const preview = {
			"a.ts": { willReview: true },
			"b.ts": { willReview: true },
			"art/1.webp": { willReview: false, reason: "binary" },
			"art/2.webp": { willReview: false, reason: "binary" },
			"prompts/x.txt": { willReview: false, reason: "unsupported_ext" },
			"gone.ts": { willReview: false, reason: "deleted" },
		};
		assert.deepEqual(fileKinds(Object.keys(preview), preview), [
			{ label: "read by OCR", count: 2 },
			{ label: "images", count: 2 },
			{ label: ".txt", count: 1 },
			{ label: "deleted", count: 1 },
		]);
	});

	it("names what an owner's files change, and counts the rest by kind and place", () => {
		const topics = reviewTopics(
			["src/about/Bio.tsx", "src/about/Links.tsx", "public/art/1.webp", "public/art/2.webp", "src/hero/Avatar.tsx"],
			[
				{ paths: ["src/about/Bio.tsx", "src/about/Links.tsx"], topic: "About section owner controls" },
				{ paths: ["src/hero/Avatar.tsx"], topic: "hero avatar" },
			],
		);
		assert.deepEqual(topics, ["About section owner controls", "hero avatar", "2 images in public/art/"]);
	});

	it("mentions logins and teams for real, never an email or anything odd", () => {
		assert.equal(ownerMention("@udasi-profound"), "@udasi-profound");
		assert.equal(ownerMention("@org/web-team"), "@org/web-team");
		assert.equal(ownerMention("dev@example.com"), "`dev@example.com`");
		assert.equal(ownerMention("@x](http://evil)"), "`@x](http://evil)`");
	});

	it("turns a log line into one a person reads", () => {
		const line = JSON.stringify({
			level: 40,
			time: 1,
			svc: "bumblebee",
			key: "hunt-d965c557a711f618",
			reason: "turn_limit",
			msg: "subagent unanswered",
		});
		assert.equal(humanLog(line), "⚠ hunt conversation ran out of turns\n");
		assert.equal(humanLog("plain\n"), "plain\n");
	});

	it("drops what's being read before the line overflows", () => {
		const s: ProgressSnapshot = {
			elapsedMs: 60_000,
			step: null,
			stages: [],
			reading: "backend/src/services/edge_artwork_backfill_repo.py",
			usd: 0,
			reused: 0,
			candidates: 0,
			finished: false,
		};
		assert.match(progressLine(s, { width: 200 }), /reading/);
		assert.doesNotMatch(progressLine(s, { width: 20 }), /reading/);
	});
});

describe("PR-controlled text in the PR description", () => {
	const ZW = String.fromCharCode(0x200b);
	it("can't mention, link or embed, however its backticks are arranged", () => {
		const payloads = [
			"1 image in public/``a` ` @org/security ![x](https://evil.com/p.png) [phish](https://evil.com) `/",
			["1 image in public/a `/", "1 image in public/` @org/security `/"].join(", "),
			"[[click](x)](//evil.com/phish)",
			"topic\n\n## heading ```\nfence",
			"see @alice and <img src=x>",
		];
		for (const p of payloads) {
			const out = plainText(p);
			assert.ok(!new RegExp(`@(?!${ZW})[a-z]`, "i").test(out), `mention survives: ${out}`);
			assert.ok(!/\]\(|!\[|<img|\n|`/.test(out), `markup survives: ${out}`);
		}
	});
});

describe("small things a person reads", () => {
	it("names a file's kind by its extension, or by its name when it has none", () => {
		assert.equal(extLabel("prompts/x.TXT"), ".txt");
		assert.equal(extLabel("Makefile"), "Makefile");
		assert.equal(extLabel("src/v1.0/Dockerfile"), "Dockerfile");
		assert.equal(extLabel(".github/CODEOWNERS"), "CODEOWNERS");
	});

	it("keeps a log line on one line, without terminal escapes or hashes", () => {
		const esc = String.fromCharCode(27);
		const line = JSON.stringify({ level: 50, msg: `design job failed\n${esc}[31mred`, job: "a\nb", err: { code: 1 } });
		const out = humanLog(line);
		assert.equal(out.split("\n").length, 2);
		assert.ok(!out.includes(esc));
		assert.match(out, /err=\{"code":1\}/);
		const key = JSON.stringify({
			level: 40,
			key: "verify-1a2b3c4d-5e6f7a8b",
			reason: "turn_limit",
			msg: "subagent unanswered",
		});
		assert.equal(humanLog(key), "⚠ verify conversation ran out of turns\n");
	});

	it("bills nothing for a stored result of a subscription's conversation", () => {
		const stored = (provider: string) => ({
			status: "done",
			findings: [],
			model: { provider, modelId: "m" },
			fallback: false,
			usage: { tokens: 10, usd: 2.5 },
			reported: true,
			notes: [],
			calls: 1,
			reads: [],
			conversationId: 1,
		});
		assert.equal(parseSubagentDone(stored("claude-code"))?.usage.usd, 0);
		assert.equal(parseSubagentDone(stored("anthropic"))?.usage.usd, 2.5);
	});
});

describe("estimate", () => {
	it("grows with the files read, not the unit count, and ignores images", () => {
		const units = [{ paths: ["a.ts", "b.ts", "art/1.webp", "art/2.png"] }];
		assert.equal(readableFiles(units), 2);
		const small = estimate(5, 15);
		const big = estimate(4, 123);
		assert.ok(big.minutes > small.minutes * 2, `${big.minutes} vs ${small.minutes}`);
		assert.ok(big.low < big.minutes && big.minutes < big.high);
	});
});
