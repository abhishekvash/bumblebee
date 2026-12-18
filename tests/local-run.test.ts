import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type Terminal, visibleWidth } from "@earendil-works/pi-tui";
import { loadLocalConfig } from "../src/config/env.ts";
import { exportFixSpec, renderFixSpec, selectAgentFindings } from "../src/local/fix-spec.ts";
import {
	deleteReview,
	findLatestReviewForBranch,
	findPriorReviewsForBranch,
	isRealBranch,
	isUserTriaged,
	latestTriagedEntry,
	listRecentRepos,
	listRepoReviews,
	loadReview,
	loadReviewCheckpoint,
	saveReviewReport,
	saveTriageState,
} from "../src/local/history.ts";
import { discardPendingRun, listPendingRuns, openRun } from "../src/local/run.ts";
import {
	carryPriorTriage,
	collectReportFindings,
	initialTriageState,
	setDecision,
	setNote,
	toggleDesign,
	triageCounts,
} from "../src/local/triage.ts";
import type { LocalReport } from "../src/local/types.ts";
import { createBumblebeeApp } from "../src/tui/app.ts";

/** A local review across runs: its id and finished work survive a stop, not a finish; one process at a time. */
describe("local review runs", () => {
	const root = mkdtempSync(join(tmpdir(), "bb-run-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	const who = { path: "/repo", head: "h".repeat(40), base: "b".repeat(40), ai: true, force: false };
	const open = (dir: string, w = who, now?: number) => {
		const r = openRun(dir, w, now);
		assert.ok(!("busy" in r), "not busy");
		return r;
	};
	const carried = { stages: {}, subagents: { "hunt-1": { status: "done" } } };

	it("keeps the id (even with nothing finished) and the finished work for the next run, until the review finishes", () => {
		const dir = join(root, "a");
		const first = open(dir);
		first.close();
		// stopped before finishing anything: the id is kept, so OCR's session can still be resumed
		const second = open(dir);
		assert.equal(second.id, first.id);
		assert.equal(second.carried, undefined);
		second.keep(carried);
		second.close();
		const third = open(dir);
		assert.equal(third.id, first.id);
		assert.deepEqual(third.carried, carried);
		third.finish();
		third.close();
		// finished: a fresh review next time
		const fresh = open(dir);
		assert.notEqual(fresh.id, first.id);
		assert.equal(fresh.carried, undefined);
		fresh.close();
		// another commit or option is another review
		const other = open(dir, { ...who, force: true });
		assert.notEqual(other.id, fresh.id);
		other.close();
	});

	it("lets one process run a review at a time, and takes over a dead process's lock", () => {
		const dir = join(root, "b");
		const held = open(dir);
		assert.deepEqual(openRun(dir, who), { busy: { pid: process.pid } });
		held.close();
		const lock = readdirSync(dir).find((f) => f.endsWith(".lock"));
		assert.equal(lock, undefined, "closing releases the lock");
		// a lock left by a process that's gone (kill -9): taken over
		const again = open(dir);
		again.close();
		const name = readdirSync(dir).find((f) => f.endsWith(".json"));
		assert.ok(name);
		writeFileSync(join(dir, name.replace(/\.json$/, ".lock")), "999999");
		const taken = open(dir);
		assert.equal(taken.id, again.id);
		taken.close();
	});

	it("reclaims a dead holder's lock past a reclaim guard left by a crashed reclaimer, and never a live one", () => {
		const dir = join(root, "d");
		const first = open(dir);
		first.close();
		const name = readdirSync(dir).find((f) => f.endsWith(".json"));
		assert.ok(name);
		const lock = join(dir, name.replace(/\.json$/, ".lock"));
		// a dead holder, and a reclaim guard a crashed reclaimer left 20s ago
		writeFileSync(lock, "999999");
		writeFileSync(`${lock}.reclaim`, "999998");
		const old = (Date.now() - 20_000) / 1000;
		utimesSync(`${lock}.reclaim`, old, old);
		const taken = open(dir);
		assert.equal(taken.id, first.id);
		// a live holder (this process) is never reclaimed
		assert.deepEqual(openRun(dir, who), { busy: { pid: process.pid } });
		taken.close();
		assert.deepEqual(
			readdirSync(dir).filter((f) => !f.endsWith(".json")),
			[],
			"no lock, guard or temp files left",
		);
	});

	it("starts over after a week", () => {
		const dir = join(root, "c");
		const first = open(dir);
		first.keep(carried);
		first.close();
		const name = readdirSync(dir).find((f) => f.endsWith(".json"));
		assert.ok(name);
		const old = (Date.now() - 8 * 24 * 3600_000) / 1000;
		utimesSync(join(dir, name), old, old);
		const later = open(dir);
		assert.notEqual(later.id, first.id);
		assert.equal(later.carried, undefined);
		later.close();
	});

	it("lists pending resumable runs and discards stopped ones cleanly", () => {
		const dir = join(root, "pending");
		const r = openRun(dir, { ...who, scope: "working-tree" }, Date.now(), {
			repoPath: "/repo",
			headRef: "WIP",
			baseRef: "main",
			headSha: who.head,
			parentSha: who.base,
			scope: "working-tree",
			ai: true,
			design: true,
			includeUntracked: true,
			force: false,
		});
		assert.ok(!("busy" in r));
		r.keep(carried);
		r.close();
		const list = listPendingRuns(dir, "/repo");
		assert.equal(list.length, 1);
		assert.equal(list[0]?.hasCarry, true);
		assert.equal(list[0]?.meta?.scope, "working-tree");
		const firstPending = list[0];
		assert.ok(firstPending);
		assert.equal(discardPendingRun(dir, firstPending.key), true);
		assert.equal(listPendingRuns(dir, "/repo").length, 0);
	});
});

function fixtureReport(): LocalReport {
	return {
		schemaVersion: 1,
		repo: "local/demo-12345678",
		repoPath: "/tmp/demo",
		branch: "feat/tui",
		scope: "working-tree",
		head: { ref: "WIP", sha: "abcdef1234567890" },
		base: { ref: "main", sha: "1234567890abcdef" },
		mergeBase: "1234567890abcdef",
		files: 3,
		plan: { units: 1, lines: 80, size: "normal", skipped: [] },
		gate: {
			conclusion: "failure",
			reasons: ["`opengrep`: Hardcoded token (src/auth.ts)"],
			blocking: [{ fp: "fp-block", title: "Hardcoded token", path: "src/auth.ts", tool: "opengrep" }],
			incomplete: [],
			waived: [],
		},
		scans: [{ scanner: "opengrep", completion: "ok", security: true, findings: 1 }],
		blockingFindings: [
			{
				fp: "fp-block",
				path: "src/auth.ts",
				line: 10,
				endLine: 12,
				severity: "low",
				title: "Hardcoded token",
				body: "Remove hardcoded token and load from env.",
				source: "opengrep",
				blocking: true,
				verified: true,
				deterministic: true,
				context: {
					startLine: 9,
					lines: [
						{ no: 9, text: "export function auth() {", diff: " " },
						{ no: 10, text: "  const token = 'demo';", diff: "+" },
					],
				},
			},
		],
		fix: [
			{
				fp: "fp-high",
				path: "src/app.ts",
				line: 25,
				endLine: 28,
				severity: "high",
				title: "Missing null check before dereference",
				body: "When `user` is undefined this throws at runtime.",
				source: "AI review (precision, verified)",
				blocking: false,
				verified: true,
				suggestion: "```ts\nif (!user) return;\n```",
			},
		],
		worthFindings: [
			{
				fp: "fp-worth",
				path: "src/app.ts",
				line: 40,
				endLine: 42,
				severity: "medium",
				title: "Retry loop lacks backoff",
				body: "Tight retry loop can amplify transient failures.",
				source: "AI review (hunter)",
				blocking: false,
				verified: false,
			},
		],
		alsoOpen: [
			{
				fp: "fp-low",
				path: "src/app.ts",
				line: 55,
				endLine: 55,
				severity: "low",
				title: "Minor naming nit",
				body: "Consider renaming `x` to `count`.",
				source: "AI review (precision, verified)",
				blocking: false,
				verified: true,
			},
		],
		inline: [],
		summaryOnly: [],
		funnel: null,
		confidence: { band: 2, headline: "Needs work", reason: "1 blocking and 1 high finding", counted: 1 },
		humanTriggers: [],
		aiCoverage: { full: true, reasons: [] },
		ai: { status: "done", models: ["agy/gemini-4-neon"], tokens: 1200, usd: 0 },
		design: { status: "done", markdown: "## Design Review\n\nLooks clean overall." },
		gaps: [],
		configErrors: [],
		problems: [],
	};
}

describe("local history, triage, and fix-spec", () => {
	const root = mkdtempSync(join(tmpdir(), "bb-hist-"));
	after(() => rmSync(root, { recursive: true, force: true }));

	it("persists per-review history & triage state, enforces prior drops, and safely fences fix-spec", () => {
		const histDir = join(root, "history");
		const expDir = join(root, "exports");
		const report = fixtureReport();

		const saved = saveReviewReport(histDir, report, {
			repoPath: "/tmp/demo",
			scope: "working-tree",
			source: "tui",
			checkpoint: { ledger: {}, settingsDigest: "s1", policySha: "p1" },
		});
		assert.deepEqual(loadReviewCheckpoint(histDir, report.repo, saved.id), {
			ledger: {},
			settingsDigest: "s1",
			policySha: "p1",
		});
		assert.equal("ledger" in saved.report, false);
		assert.equal(listRepoReviews(histDir, report.repo).length, 1);
		assert.equal(listRecentRepos(histDir).length, 1);

		// Blocking item is pre-kept; high + worth start undecided
		const findings = collectReportFindings(report);
		assert.equal(findings.length, 4);
		let triage = initialTriageState(report);
		assert.equal(triage.decisions["fp-block"], "keep");
		assert.equal(triage.decisions["fp-high"], undefined);
		assert.equal(triageCounts(report, triage).undecided, 2);

		// Mark high=keep with note, worth=drop, toggle design
		triage = setDecision(triage, "fp-high", "keep");
		triage = setNote(triage, "fp-high", "Handle in caller instead");
		triage = setDecision(triage, "fp-worth", "drop");
		triage = toggleDesign(triage);
		saveTriageState(histDir, report.repo, saved.id, triage);

		const reloaded = loadReview(histDir, report.repo, saved.id);
		assert.ok(reloaded);
		assert.equal(reloaded.triage.decisions["fp-worth"], "drop");
		assert.equal(reloaded.triage.notes["fp-high"], "Handle in caller instead");

		// Save a subsequent untriaged `--agent` run on the same branch (`head.ref: "WIP"`, `branch: "feat/tui"`)
		const agentRun = saveReviewReport(histDir, report, {
			repoPath: "/tmp/demo",
			scope: "working-tree",
			source: "agent",
		});

		// `findLatestReviewForBranch(..., { preferTriaged: true })` matches real branch AND skips untriaged agent runs!
		const prior = findLatestReviewForBranch(histDir, report.repo, "feat/tui", agentRun.id, { preferTriaged: true });
		assert.ok(prior);
		assert.equal(prior.id, saved.id);
		// `beforeCreatedAt` excludes reviews at or after the timestamp (used when viewing older history entries)
		assert.equal(
			findLatestReviewForBranch(histDir, report.repo, "feat/tui", undefined, {
				beforeCreatedAt: saved.meta.createdAt,
			}),
			undefined,
		);
		assert.equal(isUserTriaged(agentRun.meta, agentRun.triage), false);
		assert.equal(isUserTriaged(saved.meta, triage), true);
		const priorPair = findPriorReviewsForBranch(histDir, report.repo, "feat/tui", {
			excludeId: "nonexistent",
		});
		assert.ok(priorPair.prior);
		assert.ok(priorPair.priorTriage);
		const olderCheck = findPriorReviewsForBranch(histDir, report.repo, "feat/tui", {
			excludeId: saved.id,
			beforeCreatedAt: saved.meta.createdAt,
		});
		assert.equal(olderCheck.hasNewer, true);
		assert.equal(olderCheck.prior, undefined);
		// `carryPriorTriage` carries drops (never blocking) and notes, leaves prior `keep` undecided, and emits statuses
		const carried = carryPriorTriage(report, initialTriageState(report), {
			prior: { report: agentRun.report, triage: agentRun.triage },
			priorTriage: { report: prior.report, triage: prior.triage },
		});
		assert.equal(carried.carriedDrops, 1);
		assert.equal(carried.carriedNotes, 1);
		assert.equal(carried.triage.decisions["fp-worth"], "drop");
		assert.equal(carried.triage.decisions["fp-high"], undefined);
		assert.equal(carried.triage.decisions["fp-block"], "keep");
		assert.equal(carried.triage.notes["fp-high"], "Handle in caller instead");
		assert.equal(carried.statuses.get("fp-high"), "persisting");
		// Detached / generic branch labels never cross-match unrelated reviews
		assert.equal(isRealBranch("feat/tui"), true);
		assert.equal(isRealBranch("HEAD"), false);
		assert.equal(isRealBranch("WIP"), false);
		assert.equal(isRealBranch(undefined), false);
		assert.equal(latestTriagedEntry(listRepoReviews(histDir, report.repo))?.meta.id, saved.id);
		assert.equal(findLatestReviewForBranch(histDir, report.repo, "HEAD"), undefined);
		assert.equal(findLatestReviewForBranch(histDir, report.repo, "WIP"), undefined);

		// `--agent` at minSeverity=medium honors prior TUI drop on `fp-worth` while ALWAYS keeping blocking (`severity: "low"`)
		const selMed = selectAgentFindings(report, {
			minSeverity: "medium",
			prior: { report: agentRun.report, triage: agentRun.triage },
			priorTriage: { report: prior.report, triage: prior.triage },
		});
		assert.equal(selMed.suppressedByPriorDrop, 1);
		assert.deepEqual(
			selMed.items.map((x) => x.finding.fp),
			["fp-block", "fp-high"],
		);
		assert.equal(selMed.items[1]?.note, "Handle in caller instead");
		assert.equal(selMed.items[1]?.iterationStatus, "persisting");

		// Even at minSeverity=high, blocking finding (`severity: "low"`) is still included
		const sel = selectAgentFindings(report, {
			minSeverity: "high",
			prior: { report: prior.report, triage: prior.triage },
		});
		assert.deepEqual(
			sel.items.map((x) => x.finding.fp),
			["fp-block", "fp-high"],
		);

		// Fix-spec uses 4-backtick fence around triple-backtick suggestion and writes atomically
		const md = renderFixSpec({ report, items: sel.items, includeDesign: true, mode: "triage" });
		assert.match(md, /Handle in caller instead/);
		assert.match(md, /~~~~|````/);
		assert.match(md, /## Design Review/);
		const outPath = join(expDir, "spec.md");
		exportFixSpec({
			path: outPath,
			markdown: md,
			historyDir: histDir,
			repoId: report.repo,
			reviewId: saved.id,
			triage,
		});
		assert.equal(readFileSync(outPath, "utf8"), md);

		deleteReview(histDir, report.repo, saved.id);
		assert.equal(loadReviewCheckpoint(histDir, report.repo, saved.id), undefined);
		// Saving triage after a review was deleted/pruned refuses to leave an orphan `.triage.json`
		assert.throws(() => saveTriageState(histDir, report.repo, saved.id, triage), /no longer exists/);
		deleteReview(histDir, report.repo, agentRun.id);
		assert.equal(listRepoReviews(histDir, report.repo).length, 0);
	});
});

class MockTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly kittyProtocolActive = false;
	#onInput?: (data: string) => void;
	#onResize?: () => void;
	writes: string[] = [];

	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.#onInput = onInput;
		this.#onResize = onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	send(data: string): void {
		this.#onInput?.(data);
	}
	resize(cols: number, rows: number): void {
		this.columns = cols;
		this.rows = rows;
		this.#onResize?.();
	}
}

describe("Bumblebee TUI headless frame smoke test", () => {
	const root = mkdtempSync(join(tmpdir(), "bb-tui-"));
	after(() => rmSync(root, { recursive: true, force: true }));

	it("renders Home, Live, and Triage within width bounds at 120x36, 80x24, and 50x12 and handles keystrokes", async () => {
		const term = new MockTerminal(120, 36);
		const config = loadLocalConfig({ ...process.env, BB_DATA_DIR: root });
		const app = createBumblebeeApp(term, { config, headless: true });
		const doneP = app.start(root);

		const assertFrameFits = (label: string) => {
			app.tui.renderNow(true);
			const lines = app.tui.getScreenLines();
			assert.ok(lines.length > 0, `${label}: rendered frame is non-empty`);
			for (const [idx, line] of lines.entries()) {
				assert.ok(
					visibleWidth(line) <= term.columns,
					`${label} row ${idx} overflowed ${term.columns} cols (got ${visibleWidth(line)})`,
				);
			}
		};

		// Home at 120x36
		assertFrameFits("home-120x36");

		// Live (--no-ai) at 120x36
		app.live.reset({ title: "main..WIP", ai: false });
		app.live.onScanProgress({ state: "done", totalScanners: 3, findings: 1, failedScanners: 0 });
		app.showScreen("live");
		assertFrameFits("live-120x36");

		// Triage with fixture report at 120x36, navigate & mark keep/drop, switch tabs
		const report = fixtureReport();
		app.triage.load(report, initialTriageState(report));
		app.showScreen("triage");
		assertFrameFits("triage-120x36");
		term.send("j");
		term.send("y");
		term.send("x");
		term.send("2");
		assertFrameFits("triage-design-120x36");
		term.send("3");
		assertFrameFits("triage-scans-120x36");
		term.send("1");

		// Narrow Orca split-pane (80x24) + expand detail + help overlay + Esc
		term.resize(80, 24);
		assertFrameFits("triage-80x24");
		term.send("\r");
		assertFrameFits("triage-detail-80x24");
		term.send("?");
		assertFrameFits("help-overlay-80x24");
		term.send("\x1b");
		assertFrameFits("after-help-80x24");

		// Too-small guard (50x12)
		term.resize(50, 12);
		assertFrameFits("too-small-50x12");

		// Quit cleanly
		app.stop();
		await doneP;
	});
});
