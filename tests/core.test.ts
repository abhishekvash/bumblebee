import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { errorCode, errorMessage, httpStatus, isRecord } from "../src/core/errors.ts";
import { KeyedQueue } from "../src/core/keyed-queue.ts";
import { must } from "../src/core/must.ts";

describe("core/errors", () => {
	it("extracts messages, HTTP statuses, and errno codes safely from unknown values", () => {
		assert.equal(errorMessage(new Error("boom")), "boom");
		assert.equal(errorMessage("plain"), "plain");
		assert.equal(errorMessage(42), "42");

		assert.equal(httpStatus({ status: 422 }), 422);
		assert.equal(httpStatus({ status: "422" }), undefined);
		assert.equal(httpStatus(null), undefined);

		assert.equal(errorCode({ code: "ENOENT" }), "ENOENT");
		assert.equal(errorCode({ code: 1 }), 1);
		assert.equal(errorCode({ code: true }), undefined);
		assert.equal(errorCode(undefined), undefined);

		assert.equal(isRecord({ a: 1 }), true);
		assert.equal(isRecord(null), false);
		assert.equal(isRecord([1, 2]), false);
	});

	it("must() narrows non-nullish values and throws on null/undefined", () => {
		assert.equal(must("ok", "missing"), "ok");
		assert.equal(must(0, "missing"), 0);
		assert.throws(() => must(undefined, "expected value"), /expected value/);
		assert.throws(() => must(null, "expected value"), /expected value/);
	});
});

describe("core/keyed-queue", () => {
	it("serializes work per key in FIFO order, isolates errors, and runs distinct keys concurrently", async () => {
		const q = new KeyedQueue();
		const order: string[] = [];

		const p1 = q.run("a", async () => {
			order.push("a1-start");
			await new Promise((r) => setTimeout(r, 25));
			order.push("a1-end");
			return 1;
		});
		const pErr = q
			.run("a", async () => {
				order.push("a2-fail");
				throw new Error("boom");
			})
			.catch((e: unknown) => errorMessage(e));
		const p3 = q.run("a", async () => {
			order.push("a3-ok");
			return 3;
		});
		const pB = q.run("b", async () => {
			order.push("b1-concurrent");
			return "b";
		});

		const [r1, rErr, r3, rB] = await Promise.all([p1, pErr, p3, pB]);
		assert.equal(r1, 1);
		assert.equal(rErr, "boom");
		assert.equal(r3, 3);
		assert.equal(rB, "b");
		assert.ok(order.indexOf("a1-end") < order.indexOf("a2-fail"));
		assert.ok(order.indexOf("a2-fail") < order.indexOf("a3-ok"));
		assert.ok(order.indexOf("b1-concurrent") < order.indexOf("a1-end"));
	});
});
