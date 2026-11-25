import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { type CarryScope, carriedOcr, carriedSubagent, clear, load, save, use } from "../src/durable/carry.ts";
import { openHarness } from "../src/durable/harness.ts";
import type { AnyRuntime } from "../src/durable/util.ts";

describe("carry: what a rate-limited review hands its re-review", () => {
	it("applies only to the same code, policy and scope, and only inside `use`", async () => {
		const h = await openHarness(new MemoryStorage(), createModels(), { tasks: [] });
		const pr = "acme/demo#1" as const;
		const scope: CarryScope = {
			generation: 3,
			headSha: "h".repeat(40),
			deltaFrom: "d".repeat(40),
			configSha: "c".repeat(40),
			aiOn: true,
			forced: false,
		};
		const carried = {
			stages: { hunt: '{"done":1}' },
			subagents: { "hunt-abc": { status: "done" } },
			ocr: { status: "done" },
		};
		await h.commit(async (tx) => {
			await save(tx, pr, scope, carried);
		}, ctx);
		// load reads through a task runtime; the harness snapshot has the same shape
		const rt = h as unknown as AnyRuntime;
		assert.deepEqual(await load(rt, pr, scope, ctx), carried);
		for (const other of [
			{ ...scope, generation: 4 },
			{ ...scope, headSha: "x".repeat(40) },
			{ ...scope, deltaFrom: "x".repeat(40) },
			{ ...scope, configSha: "x".repeat(40) },
			{ ...scope, forced: true },
			{ ...scope, aiOn: false },
		])
			assert.equal(await load(rt, pr, other, ctx), undefined, JSON.stringify(other));

		assert.equal(carriedSubagent(7, "hunt-abc"), undefined);
		await use(7, carried, async () => {
			assert.deepEqual(carriedSubagent(7, "hunt-abc"), { status: "done" });
			assert.equal(carriedSubagent(8, "hunt-abc"), undefined, "another task never sees it");
			assert.deepEqual(carriedOcr(7), { status: "done" });
		});
		assert.equal(carriedSubagent(7, "hunt-abc"), undefined, "gone once the phase is done");

		await h.commit(async (tx) => {
			await clear(tx, pr);
		}, ctx);
		assert.deepEqual(await load(rt, pr, scope, ctx), { stages: {}, subagents: {}, ocr: null });
		await h.close(ctx);
	});
});
