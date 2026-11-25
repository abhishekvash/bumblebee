import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { loadConfig } from "../src/config/env.ts";
import { Admission, classifyFailure, IN_PROCESS_WAIT_MS, rateLimitBackoff } from "../src/models/admission.ts";
import { buildRoles } from "../src/models/index.ts";

/** A per-minute rate limit is a short cooldown; only an exhausted balance or quota is a (6-hour) billing stop. */
describe("failure classification", () => {
	it("reads OpenAI's per-minute 429 as a rate limit, though it mentions billing and a payment method", () => {
		const tpm =
			'429 Too Many Requests {"code": "rate_limit_exceeded", "message": "Rate limit reached for gpt-6.2-sol in organization org-x on tokens per min (TPM): Limit 1000000, Used 879001, Requested 147953. Please try again in 1.618s. Visit https://platform.openai.com/account/rate-limits to learn more. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing."}';
		assert.equal(classifyFailure(tpm), "rate_limit");
		assert.equal(classifyFailure("You've hit your usage limit"), "rate_limit");
	});
	it("keeps exhausted quotas and balances as billing stops", () => {
		assert.equal(
			classifyFailure(
				'429 {"code":"insufficient_quota","message":"You exceeded your current quota, check your plan and billing details"}',
			),
			"billing",
		);
		assert.equal(classifyFailure("Your credit balance is too low to access the Anthropic API"), "billing");
		assert.equal(classifyFailure("402 payment required"), "billing");
		assert.equal(classifyFailure("socket hang up"), "transient");
	});
	it("backs off on rate limits in a row: a provider's short 'try again in' is a floor, not the wait", () => {
		const none = () => 0;
		assert.deepEqual(
			[1, 2, 3, 4, 5].map((n) => rateLimitBackoff(n, none)),
			[15_000, 30_000, 60_000, 120_000, 120_000],
		);
		assert.equal(
			rateLimitBackoff(1, () => 1),
			12_000,
			"up to 20% shorter at random",
		);
		// never past the in-process wait: a rate limit is sat out, not a stop
		for (let n = 1; n <= 10; n++) assert.ok(rateLimitBackoff(n, () => 0.999) <= IN_PROCESS_WAIT_MS);

		const roles = buildRoles(loadConfig({ BB_DATA_DIR: "/tmp/bb-backoff" }).models);
		const a = new Admission(createModels(), { roles });
		const tpm = "429 Rate limit reached for gpt-6.2-sol on tokens per min (TPM). Please try again in 1.913s.";
		const wait = () => (a.coolingUntil("openai") ?? 0) - Date.now();
		// four calls refused in the same window are one rate limit
		for (let k = 0; k < 4; k++) a.report("openai", { ok: false, message: tpm });
		assert.ok(wait() > 11_000 && wait() <= 15_000, `a burst: ${wait()}`);
		// a success resets the streak (the cooldown already open stays)
		a.report("openai", { ok: true });
		a.report("anthropic", { ok: false, message: tpm });
		assert.ok((a.coolingUntil("anthropic") ?? 0) - Date.now() <= 18_000);
	});

	it("runs a role's pool as wide as its provider's slots; BB_OPUS_SLOTS sets Opus's on both routes", () => {
		const login = loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_ANTHROPIC_MODE: "subscription" });
		const roles = buildRoles(login.models);
		assert.equal(new Admission(createModels(), { roles }).width("verify"), 2, "the Claude login's default");
		assert.equal(login.models.opusSlots, undefined);
		const four = loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_ANTHROPIC_MODE: "subscription", BB_OPUS_SLOTS: "4" });
		assert.equal(four.models.opusSlots, 4);
		const a = new Admission(createModels(), { roles, opusSlots: 4 });
		assert.deepEqual([a.width("hunt"), a.width("verify"), a.width("consolidate")], [4, 4, 4]);
		const api = buildRoles(
			loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_ANTHROPIC_MODE: "api", ANTHROPIC_API_KEY: "sk-test" }).models,
		);
		assert.equal(new Admission(createModels(), { roles: api, opusSlots: 3 }).width("verify"), 3);
		assert.throws(() => loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_OPUS_SLOTS: "0" }));
	});
});
