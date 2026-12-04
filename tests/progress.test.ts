import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { progressLine, terminalStatus } from "../src/local/progress-view.ts";
import {
	inStage,
	type ProgressSnapshot,
	type ProgressTimings,
	progressCached,
	progressFiles,
	progressJob,
	progressPlan,
	progressWait,
	withProgress,
} from "../src/review/progress.ts";

/** A tracker on a hand-moved clock; every change is delivered (no throttle, no ticks). */
function tracked() {
	let t = 0;
	const snaps: ProgressSnapshot[] = [];
	const opts = {
		estimate: { 1: 16, 2: 10, 3: 5 } as const,
		sink: (s: ProgressSnapshot) => snaps.push(s),
		startedAt: 0,
		now: () => t,
		throttleMs: 0,
		tickMs: 0,
	};
	return {
		opts,
		snaps,
		at: (min: number) => {
			t = min * 60_000;
		},
		last: () => {
			const s = snaps.at(-1);
			assert.ok(s);
			return s;
		},
	};
}

describe("review progress", () => {
	it("counts jobs per stage, reused work apart, and spend only for what ran here", async () => {
		const p = tracked();
		await withProgress(p.opts, () =>
			inStage("hunt", async () => {
				progressPlan(4);
				const a = progressJob("a");
				a.settle("done", { source: "replayed", usd: 9, findings: 2 });
				const b = progressJob("b");
				b.running();
				b.activity("src/x.ts");
				const mid = p.last();
				assert.deepEqual(
					mid.stages.map((s) => [s.name, s.state, s.total, s.settled, s.running]),
					[["hunt", "running", 4, 1, 1]],
				);
				assert.equal(mid.reading, "src/x.ts");
				b.settle("done", { usd: 1.5, findings: 3 });
				progressJob("c").settle("failed");
				// a rerun of a failed job is still one job
				progressJob("c").settle("done", { usd: 0.5 });
				progressJob("d").settle("done", { source: "carried", findings: 1 });
			}),
		);
		const s = p.last();
		assert.equal(s.finished, true);
		assert.deepEqual(
			s.stages.map((x) => [x.state, x.total, x.settled, x.failed]),
			[["done", 4, 4, 0]],
		);
		assert.equal(s.usd, 2);
		assert.equal(s.reused, 2);
		assert.equal(s.candidates, 6);
		assert.equal(s.reading, undefined, "nothing is being read once nothing runs");
	});

	it("marks a stage whose stored output came back, and leaves a stage that threw as it was", async () => {
		const p = tracked();
		await withProgress(p.opts, async () => {
			await inStage("checks", async () => progressCached());
			await inStage("verify", async () => {
				throw new Error("wait for a model");
			}).catch(() => undefined);
		});
		assert.deepEqual(
			p.last().stages.map((x) => [x.name, x.state]),
			[
				["checks", "cached"],
				["verify", "running"],
			],
		);
	});

	it("estimates what's left from the plan, then from the pace it sees, and pauses the ETA during a wait", async () => {
		const p = tracked();
		await withProgress(p.opts, () =>
			inStage("hunt", async () => {
				progressPlan(4);
				const eta = () => {
					const e = p.last().eta;
					assert.ok(e, "an ETA");
					return (e.lowMs + e.highMs) / 2 / 60_000;
				};
				progressJob("a").running();
				// nothing done yet: the estimate (16 + 10 + 5 minutes)
				assert.ok(Math.abs(eta() - 31) < 0.01, `${eta()}`);
				// half the hunters done in 4 minutes, twice as fast as the 16 the estimate allowed: less left
				p.at(4);
				progressJob("a").settle("done");
				progressJob("b").settle("done");
				const faster = eta();
				assert.ok(faster < 31 - 4 && faster > 15, `${faster}`);
				// a pause: no ETA, the wait instead; resuming brings it back
				const resume = progressWait("Opus cooling down", 10 * 60_000);
				assert.equal(p.last().eta, undefined);
				assert.deepEqual(p.last().wait, { why: "Opus cooling down", until: 10 * 60_000 });
				resume();
				assert.equal(p.last().wait, undefined);
				assert.ok(p.last().eta);
			}),
		);
	});

	it("tracks stage files, and two reviews never see each other's progress", async () => {
		const a = tracked();
		const b = tracked();
		await Promise.all([
			withProgress(a.opts, () =>
				inStage("precision", async () => {
					await new Promise((r) => setTimeout(r, 5));
					progressFiles(12, 40);
				}),
			),
			withProgress(b.opts, () => inStage("hunt", async () => progressPlan(2))),
		]);
		assert.deepEqual(
			a.snaps.flatMap((s) => s.stages.map((x) => x.name)).filter((n, i, all) => all.indexOf(n) === i),
			["precision"],
		);
		assert.ok(a.snaps.some((s) => s.stages[0]?.files?.done === 12 && s.stages[0].files.total === 40));
		assert.deepEqual(
			b.last().stages.map((x) => x.name),
			["hunt"],
		);
	});

	it("is a no-op outside a tracked review", async () => {
		progressPlan(3);
		progressFiles(1, 2);
		progressWait("x", 1)();
		const j = progressJob("k");
		j.running();
		j.settle("done");
		assert.equal(await inStage("hunt", async () => 42), 42);
	});

	it("renders one line: step, stages, candidates, spend, ETA, the file being read", () => {
		const line = progressLine({
			elapsedMs: 18 * 60_000,
			step: 1,
			stages: [
				{ name: "precision", state: "running", settled: 0, running: 1, failed: 0, files: { done: 76, total: 120 } },
				{ name: "hunt", state: "running", total: 8, settled: 3, running: 2, failed: 0 },
				{ name: "checks", state: "done", total: 4, settled: 4, running: 0, failed: 1 },
				{ name: "design", state: "cached", settled: 0, running: 0, failed: 0 },
			],
			reading: "backend/src/services/voice/providers/livekit_provider_registry.py",
			usd: 4.1,
			reused: 0,
			candidates: 41,
			eta: { lowMs: 40 * 60_000, highMs: 55 * 60_000 },
			finished: false,
		});
		assert.equal(
			line,
			"[18m] │ step 1/3 finding issues: precision 76/120 files · hunters 3/8 (2 running) · checks 4/4 ✓, 1 failed · design ✓ (stored) │ 41 candidates so far · ~$4.10 · ~40–55m left │ reading …/voice/providers/livekit_provider_registry.py",
		);
		const paused = progressLine({
			elapsedMs: 61 * 60_000,
			step: 2,
			stages: [{ name: "verify", state: "running", total: 39, settled: 12, running: 2, failed: 0, note: "311 claims" }],
			usd: 0,
			reused: 6,
			candidates: 0,
			wait: { why: "Opus cooling down", until: Date.UTC(2026, 0, 1, 14, 5) },
			finished: false,
		});
		assert.match(
			paused,
			/^\[1h01m\] │ step 2\/3 checking them: verifier 12\/39 \(2 running\) │ 311 claims │ 6 reused · paused: Opus cooling down, back ~/,
		);
	});

	it("keeps a live line on a TTY, and prints only step changes (or once a minute) elsewhere", () => {
		const base: ProgressSnapshot = {
			elapsedMs: 0,
			step: 1,
			stages: [],
			usd: 0,
			reused: 0,
			candidates: 0,
			finished: false,
		};
		const tty: string[] = [];
		const live = terminalStatus({ write: (s) => tty.push(s), isTTY: true, columns: 200 });
		live.progress(base);
		live.line("a note");
		live.close();
		assert.deepEqual(tty, [
			"[0m] │ step 1/3 finding issues: ",
			"\r\x1b[2K",
			"a note\n",
			"[0m] │ step 1/3 finding issues: ",
			"\r\x1b[2K",
		]);

		const piped: string[] = [];
		const plain = terminalStatus({ write: (s) => piped.push(s) });
		plain.progress(base);
		plain.progress({ ...base, elapsedMs: 1000 });
		plain.progress({ ...base, step: 2 });
		plain.progress({ ...base, step: 2, finished: true });
		assert.equal(piped.length, 3, piped.join(""));
	});

	it("says where the time went: stage spans, each job's queue and slot time, pauses", async () => {
		const p = tracked();
		let timings: ProgressTimings | undefined;
		await withProgress(
			{
				...p.opts,
				onTimings: (t) => {
					timings = t;
				},
			},
			async () => {
				await inStage("hunt", async () => {
					const a = progressJob("a");
					p.at(2);
					a.running();
					p.at(5);
					// gave its slot back for a cooldown, then ran again
					a.waiting();
					const resume = progressWait("openai cooling down", 6 * 60_000);
					p.at(6);
					resume();
					a.running();
					p.at(10);
					a.settle("done");
					progressJob("b").settle("done", { source: "replayed" });
				});
				await inStage("verify", async () => {
					p.at(12);
				});
			},
		);
		assert.ok(timings);
		assert.equal(timings.totalMs, 12 * 60_000);
		const [hunt, verify] = timings.stages;
		assert.deepEqual(
			[hunt?.name, hunt?.startMs, hunt?.endMs, hunt?.jobs, hunt?.ran, hunt?.reused, hunt?.slotMs],
			["hunt", 0, 10 * 60_000, 2, 1, 1, 7 * 60_000],
		);
		assert.deepEqual([verify?.startMs, verify?.endMs], [10 * 60_000, 12 * 60_000]);
		const a = timings.jobs.find((j) => j.key === "a");
		assert.deepEqual([a?.queuedMs, a?.runMs, a?.waits, a?.endMs], [2 * 60_000, 7 * 60_000, 1, 10 * 60_000]);
		assert.deepEqual(timings.pauses, [{ why: "openai cooling down", startMs: 5 * 60_000, ms: 60_000 }]);
	});
});
