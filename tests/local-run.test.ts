import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openRun } from "../src/local/run.ts";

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
	const carried = { stages: {}, subagents: { "hunt-1": { status: "done" } }, ocr: null };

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
});
