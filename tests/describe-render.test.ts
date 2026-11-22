import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LedgerEntry, StoredOverview } from "../src/durable/docs.ts";
import { scoreConfidence } from "../src/review/confidence.ts";
import { chooseDescribeMode, parseDescribeNote } from "../src/review/describe.ts";
import { computeGate } from "../src/review/gate.ts";
import { DESCRIPTION_END, DESCRIPTION_START } from "../src/review/markers.ts";
import { parseDiagramSpec, renderMermaid } from "../src/review/mermaid.ts";
import { parseRecheckNote } from "../src/review/recheck.ts";
import { renderDescription, renderSummary } from "../src/review/render.ts";

describe("describe mode selection & schema parsers", () => {
	const prev: StoredOverview = {
		sha: "aaa1111",
		baseSha: "base1",
		mergeBase: "mb1",
		totalLines: 200,
		tldr: "Simplifies onboarding.",
		changeType: "product",
		humanReview: [],
	};

	it("selects delta only for small non-structural ancestor pushes and excludes carriedPaths", () => {
		assert.equal(
			chooseDescribeMode(prev, {
				baseSha: "base1",
				mergeBase: "mb1",
				reason: "push",
				incremental: true,
				prevIsAncestor: true,
				filesAddedOrRemoved: false,
				trueDeltaPaths: ["src/a.ts", "src/b.ts"],
				deltaLines: 30,
			}),
			"delta",
		);
		// Force-push / rebase (!prevIsAncestor) forces full refresh (H9)
		assert.equal(
			chooseDescribeMode(prev, {
				baseSha: "base1",
				mergeBase: "mb1",
				reason: "push",
				incremental: true,
				prevIsAncestor: false,
				filesAddedOrRemoved: false,
				trueDeltaPaths: ["src/a.ts"],
				deltaLines: 10,
			}),
			"full",
		);
		// File added/removed forces full refresh
		assert.equal(
			chooseDescribeMode(prev, {
				baseSha: "base1",
				mergeBase: "mb1",
				reason: "push",
				incremental: true,
				prevIsAncestor: true,
				filesAddedOrRemoved: true,
				trueDeltaPaths: ["src/a.ts"],
				deltaLines: 10,
			}),
			"full",
		);
		// >= 3 delta files forces full refresh
		assert.equal(
			chooseDescribeMode(prev, {
				baseSha: "base1",
				mergeBase: "mb1",
				reason: "push",
				incremental: true,
				prevIsAncestor: true,
				filesAddedOrRemoved: false,
				trueDeltaPaths: ["a.ts", "b.ts", "c.ts"],
				deltaLines: 10,
			}),
			"full",
		);
	});

	it("validates describe and recheck tool payloads", () => {
		assert.equal(parseDescribeNote(undefined).ok, false);
		assert.equal(parseDescribeNote({ unchanged: true }).ok, true);
		assert.equal(
			parseDescribeNote({
				tldr: "Adds caching.",
				changeType: "engineering",
				humanReview: [{ path: "src/cache.ts", startLine: 12, why: "Check TTL" }],
			}).ok,
			true,
		);
		// M-C: oversized diagram (>12 nodes) and malformed optional humanReview item still preserve valid TL;DR
		const oversizedOk = parseDescribeNote({
			tldr: "Reworks router pipeline.",
			changeType: "engineering",
			diagram: {
				kind: "flowchart",
				nodes: Array.from({ length: 13 }, (_, i) => ({ id: `k${i}`, label: "A".repeat(120) })),
				edges: [{ from: "k0", to: "k1" }],
			},
			humanReview: [{ bad: true }, { path: "src/router.ts", why: "Check edge cases" }],
		});
		assert.equal(oversizedOk.ok, true);
		assert.equal(oversizedOk.ok ? oversizedOk.data.tldr : "", "Reworks router pipeline.");
		assert.equal(
			parseDiagramSpec({
				kind: "flowchart",
				nodes: Array.from({ length: 13 }, (_, i) => ({ id: `k${i}`, label: "A" })),
				edges: [{ from: "k0", to: "k1" }],
			}),
			undefined,
		);
		const longLabelSpec = parseDiagramSpec({
			kind: "flowchart",
			direction: "LR",
			nodes: [
				{ id: "n1", label: "L".repeat(120) },
				{ id: "n2", label: "End" },
			],
			edges: [{ from: "n1", to: "n2" }],
		});
		assert.ok(longLabelSpec);
		const longMermaid = renderMermaid(longLabelSpec);
		assert.ok(longMermaid && /n0\["L{79}…"\]/.test(longMermaid));
		assert.equal(parseRecheckNote(undefined).ok, false);
		assert.equal(
			parseRecheckNote({
				verdicts: [
					{ id: 1, status: "fixed", evidence: [{ path: "a.ts", startLine: 1, endLine: 2, quote: "return ok;" }] },
				],
			}).ok,
			true,
		);
	});
});

describe("renderDescription", () => {
	const passGate = computeGate([], {});
	const conf5 = scoreConfidence({
		headSha: "head1234",
		gate: passGate,
		entries: [],
		threadByComment: new Map(),
		writerLogins: new Set(),
		coverage: { full: true, reasons: [] },
	});

	it("renders Product/UX overview with Mermaid, human-review dedupe, and big bold bottom confidence", () => {
		const mermaid = renderMermaid({
			kind: "flowchart",
			direction: "LR",
			nodes: [
				{ id: "a", label: "Before: 4 steps" },
				{ id: "b", label: "After: 2 steps" },
			],
			edges: [{ from: "a", to: "b" }],
		})!;
		const openBug: LedgerEntry = {
			fp: "fp1",
			origin: "ai:ocr",
			rule: "bug",
			path: "src/flow.ts",
			startLine: 20,
			endLine: 22,
			side: "RIGHT",
			severity: "medium",
			title: "Bug",
			deterministic: false,
			blocking: false,
			status: "open",
			firstSeenSha: "head1234",
			lastSeenSha: "head1234",
			commentId: 90,
			threadId: "T90",
			inSummary: false,
			waiver: null,
			suppressedBy: null,
		};
		const conf4 = scoreConfidence({
			headSha: "head1234",
			gate: passGate,
			entries: [openBug],
			threadByComment: new Map(),
			writerLogins: new Set(),
			coverage: { full: true, reasons: [] },
		});
		const { block, shrink } = renderDescription({
			runId: "1.5",
			headSha: "head1234",
			pr: { owner: "acme", repo: "web", number: 42 },
			summaryCommentId: 500,
			overview: {
				sha: "head1234",
				baseSha: "base0",
				mergeBase: "mb0",
				totalLines: 120,
				tldr: "Streamlines onboarding from 4 screens to 2.",
				changeType: "product",
				userFlow: { before: "4 screens", after: "2 screens" },
				mermaid,
				humanReview: [
					{ path: "src/flow.ts", startLine: 21, why: "Overlaps open bug and should be deduped" },
					{ path: "src/flow.ts", why: "Line-less item on open bug path should also be deduped (M7)" },
					{ path: "src/redirect.ts", startLine: 10, endLine: 15, why: "Confirm legacy URL redirect stays permanent" },
				],
			},
			openFixEntries: [openBug],
			humanTriggers: [{ kind: "human_path", label: "Sensitive path", paths: ["src/auth/session.ts"] }],
			humanReviewEnabled: true,
			diagramEnabled: true,
			confidence: conf4,
			showConfidence: true,
		});

		assert.ok(block.startsWith(DESCRIPTION_START));
		assert.ok(block.endsWith(DESCRIPTION_END));
		assert.match(block, /`Product \/ UX` · \*\*Confidence: 4\/5\*\* 🟡/);
		assert.match(block, /\*\*User-facing change:\*\*/);
		assert.match(block, /```mermaid/);
		assert.match(block, /#### 👀 Needs human review/);
		assert.match(block, /src\/auth\/session\.ts/);
		assert.match(block, /src\/redirect\.ts:10-15/);
		assert.ok(!block.includes("Overlaps open bug"), "render-time dedupe must drop overlapping AI humanReview item");
		assert.ok(
			!block.includes("Line-less item"),
			"render-time dedupe must drop line-less AI humanReview item on bug path",
		);
		assert.match(block, /## \*\*🟡 Merge Confidence: 4 \/ 5 — Merge after fixing medium issues\*\*/);
		assert.match(block, /issuecomment-500/);

		// Progressive shrinking drops optional sections before confidence verdict
		const compact = shrink(520);
		assert.ok(compact && compact.length <= 520);
		assert.ok(!compact.includes("```mermaid"));
		assert.match(compact, /Merge Confidence: 4 \/ 5/);
		assert.equal(shrink(300), null);
	});

	it("omits User-facing change, Mermaid, and Needs human review completely on clean Engineering PRs", () => {
		const { block } = renderDescription({
			runId: "1.6",
			headSha: "head1234",
			pr: { owner: "acme", repo: "api", number: 7 },
			overview: {
				sha: "head1234",
				baseSha: "base0",
				mergeBase: "mb0",
				totalLines: 40,
				tldr: "Refactors cache key helper.",
				changeType: "engineering",
				humanReview: [],
			},
			humanTriggers: [],
			humanReviewEnabled: true,
			diagramEnabled: true,
			confidence: conf5,
			showConfidence: true,
		});
		assert.match(block, /`Engineering` · \*\*Confidence: 5\/5\*\* 🟢/);
		assert.ok(!block.includes("User-facing change"));
		assert.ok(!block.includes("```mermaid"));
		assert.ok(!block.includes("Needs human review"));
		assert.match(block, /## \*\*🟢 Merge Confidence: 5 \/ 5 — Ready to merge\*\*/);

		const hiddenConfCheck = renderSummary({
			runId: "1.7",
			headSha: "head1234",
			pr: { owner: "acme", repo: "api", number: 7 },
			gate: passGate,
			scans: [],
			posted: 0,
			openEntries: [],
			fixedNow: [],
			possiblyFixed: [],
			ai: { status: "done", reviewers: 3, findings: 0 },
			reviewedShas: ["head1234"],
			confidence: conf5,
			showConfidence: false,
		}).checkText;
		assert.ok(
			!hiddenConfCheck.includes("Merge confidence"),
			"showConfidence: false must omit Merge confidence check section",
		);
	});
});
