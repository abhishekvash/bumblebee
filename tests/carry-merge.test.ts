import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { merge } from "../src/durable/carry.ts";

/** A review that picked up carried work and stopped again keeps what it never got to. */
describe("carry merge", () => {
	it("lays this run's work over what was carried in, keeping what it didn't reach", () => {
		const prev = {
			stages: { hunt: "h1", checks: "c1" },
			subagents: { "verify-c1": { a: 1 }, "verify-c2": { b: 2 } },
			ocr: { status: "done" },
		};
		// stopped during scanning: nothing new
		assert.deepEqual(merge(prev, { stages: {}, subagents: {}, ocr: null }), prev);
		// reached one chunk again (rewritten) and finished design
		assert.deepEqual(merge(prev, { stages: { design: "d2" }, subagents: { "verify-c1": { a: 3 } }, ocr: null }), {
			stages: { hunt: "h1", checks: "c1", design: "d2" },
			subagents: { "verify-c1": { a: 3 }, "verify-c2": { b: 2 } },
			ocr: { status: "done" },
		});
		const next = { stages: {}, subagents: {}, ocr: null };
		assert.equal(merge(undefined, next), next);
	});
});
