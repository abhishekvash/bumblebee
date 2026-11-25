import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultRepoConfig } from "../src/config/repo-config.ts";
import { type Finding, fingerprint } from "../src/core/finding.ts";
import { assess } from "../src/review/assess.ts";
import type { Prepared } from "../src/review/pipeline.ts";
import type { ScanResult } from "../src/scanners/types.ts";

const diff = [
	"diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
	"--- a/.github/workflows/ci.yml",
	"+++ b/.github/workflows/ci.yml",
	"@@ -1,2 +1,4 @@",
	" name: ci",
	" on: push",
	"+permissions: write-all",
	"+jobs: {}",
	"",
].join("\n");

const prepared = {
	repo: "acme/demo",
	headSha: "h".repeat(40),
	baseSha: "b".repeat(40),
	mergeBase: "b".repeat(40),
	deltaFrom: "b".repeat(40),
	changedPaths: [".github/workflows/ci.yml"],
	deltaPaths: [".github/workflows/ci.yml"],
	diff,
	base: { config: defaultRepoConfig(), configErrors: [], checks: [], scannerFiles: {} },
} as unknown as Prepared;

// an advisory (non-security, non-blocking) scanner finding at medium: inline on GitHub, never posted locally
const advisory: Finding = {
	origin: { kind: "scanner", tool: "zizmor" },
	rule: "excessive-permissions",
	path: ".github/workflows/ci.yml",
	startLine: 3,
	endLine: 3,
	severity: "medium",
	title: "Workflow grants write-all permissions",
	body: "Scope the token to what the jobs need.",
};
const scans: ScanResult[] = [
	{ scanner: "zizmor", completion: "ok", security: false, findings: [advisory], durationMs: 1 },
];

describe("assess: one verdict for GitHub and local", () => {
	it("scores a review the same whether its inline findings were posted or not", async () => {
		const a = () =>
			assess({
				prepared,
				scans,
				ai: null,
				checks: null,
				design: null,
				funnel: null,
				aiCoverage: { full: true, reasons: [] },
				ledger: {},
			});
		const first = a();
		assert.equal(first.agg.inline.length, 1, "the finding is placed inline");
		const fp = fingerprint(advisory);

		const local = await first.settle();
		const github = await a().settle({
			posted: new Map([[fp, 4242]]),
			rejectedFps: new Set(),
			threadByComment: new Map(),
			botLogin: "bumblebee[bot]",
			writers: async () => new Set(),
		});
		assert.equal(github.confidence.counted.length, 1, "GitHub counts the posted medium finding");
		assert.equal(local.confidence.band, github.confidence.band);
		assert.deepEqual(
			local.confidence.counted.map((c) => [c.fp, c.weight]),
			github.confidence.counted.map((c) => [c.fp, c.weight]),
		);
		assert.equal(local.nextLedger[fp]?.disposition, "fix");
		assert.ok((local.nextLedger[fp]?.commentId ?? 0) < 0, "a stand-in id, never a real comment id");
	});
});
