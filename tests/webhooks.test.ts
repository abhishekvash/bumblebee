import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Hono } from "hono";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { PrStateDoc, SlotsDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { GitHubApp } from "../src/github/app.ts";
import { mountWebhooks } from "../src/github/webhooks.ts";
import { setServices } from "../src/runtime.ts";

async function until(pred: () => Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for: ${label}`);
}

describe("webhooks → durable routing", () => {
	it("verifies signatures, dedupes deliveries, enforces slots, supersedes pushes, and handles draft/close", {
		timeout: 15_000,
	}, async () => {
		const prevDebounceAll = process.env.BB_DEBOUNCE_ALL;
		process.env.BB_DEBOUNCE_ALL = "1";
		const dir = mkdtempSync(join(tmpdir(), "bb-wh-test-"));
		const silentLog = pino({ level: "silent" });
		const SECRET = "test-secret";
		const settings = { maxReviews: 2, paused: false, debounceMs: 600_000 };
		setServices({
			config: loadConfig({ BB_DATA_DIR: dir }),
			log: silentLog,
			settings,
			botLogin: "bumblebee[bot]",
		} as never);
		const harness = await openHarness(new MemoryStorage(), createModels() as never);
		after(async () => {
			await harness.close(ctx);
			rmSync(dir, { recursive: true, force: true });
			if (prevDebounceAll === undefined) delete process.env.BB_DEBOUNCE_ALL;
			else process.env.BB_DEBOUNCE_ALL = prevDebounceAll;
		});
		harness.resume();

		const app = new GitHubApp({ appId: "1", privateKey: "x", webhookSecret: SECRET });
		const http = new Hono();
		mountWebhooks(http, {
			app,
			harness,
			settings: () => settings,
			mention: "@bumblebee",
			botLogin: "bumblebee[bot]",
			log: silentLog,
			context: ctx,
		});

		let n = 0;
		const send = async (event: string, payload: unknown, opts: { delivery?: string; badSig?: boolean } = {}) => {
			const body = JSON.stringify(payload);
			const sig = `sha256=${createHmac("sha256", opts.badSig ? "nope" : SECRET)
				.update(body)
				.digest("hex")}`;
			const res = await http.request("/webhooks", {
				method: "POST",
				body,
				headers: {
					"x-hub-signature-256": sig,
					"x-github-event": event,
					"x-github-delivery": opts.delivery ?? `d${++n}`,
					"content-type": "application/json",
				},
			});
			return res.status;
		};
		const pr = (num: number, head: string, extra: Record<string, unknown> = {}) => ({
			installation: { id: 7 },
			repository: { full_name: "acme/api", default_branch: "main" },
			pull_request: {
				number: num,
				head: { sha: head, ref: "f" },
				base: { sha: "base0", ref: "main", repo: { clone_url: "x" } },
				user: { login: "dev", type: "User" },
				draft: false,
				title: "t",
				body: "b",
				merged: false,
				...extra,
			},
		});
		const state = (k: string) => harness.snapshot(PrStateDoc, k, ctx);
		const slots = () => harness.snapshot(SlotsDoc, ctx);

		assert.equal(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { badSig: true }), 401);
		assert.equal(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { delivery: "fixed-1" }), 202);
		assert.equal(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { delivery: "fixed-1" }), 200);
		assert.equal((await state("acme/api#1"))?.generation, 1);

		await send("pull_request", { action: "opened", ...pr(2, "b1") });
		await send("pull_request", { action: "opened", ...pr(3, "c1") });
		await until(async () => {
			const sl = await slots();
			return Object.keys(sl?.held ?? {}).length === 2 && (sl?.waiting.some((w) => w.pr === "acme/api#3") ?? false);
		}, "2 slots held and PR 3 waiting");

		const firstTask = (await state("acme/api#1"))!.active!.taskId;
		await send("pull_request", { action: "synchronize", ...pr(1, "a2") });
		await send("pull_request", { action: "synchronize", ...pr(1, "a3") });
		await until(async () => {
			const live = new Set((await harness.inspect(ctx)).tasks.map((t) => t.record.id as number));
			return !live.has(firstTask);
		}, "superseded task aborted");
		const s1 = await state("acme/api#1");
		assert.equal(s1!.headSha, "a3");
		assert.equal(s1!.generation, 3);
		assert.ok(Object.keys((await slots())!.held).length <= 2);

		await send("pull_request", { action: "converted_to_draft", ...pr(2, "b1", { draft: true }) });
		await until(async () => {
			const s2 = await state("acme/api#2");
			return s2?.draft === true && s2.pending === null && s2.active === null;
		}, "PR 2 converted to draft and aborted");

		await send("pull_request", { action: "closed", ...pr(3, "c1", { merged: false }) });
		await until(async () => {
			const s3 = await state("acme/api#3");
			const sl = await slots();
			return s3?.closed === true && !(sl?.waiting.some((w) => w.pr === "acme/api#3") ?? false);
		}, "PR 3 closed and removed from waiting queue");

		assert.equal(await send("issues", { action: "opened", installation: { id: 7 } }), 200);
		assert.equal(
			await send("issue_comment", {
				action: "created",
				installation: { id: 7 },
				repository: { full_name: "acme/api" },
				issue: { number: 1, pull_request: {} },
				comment: { id: 5, body: "@bumblebee review", user: { login: "bumblebee[bot]", type: "Bot" } },
			}),
			200,
		);
	});
});
