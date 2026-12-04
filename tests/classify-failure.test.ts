import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config/env.ts";
import { defaultHarnessesConfig, poolCapsFromConfig } from "../src/harnesses/config.ts";
import { Admission, classifyFailure, IN_PROCESS_WAIT_MS, rateLimitBackoff } from "../src/models/admission.ts";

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

		const a = new Admission({ caps: poolCapsFromConfig(defaultHarnessesConfig()) });
		const tpm = "429 Rate limit reached for gemini-4-neon on tokens per min (TPM). Please try again in 1.913s.";
		const wait = () => (a.coolingUntil("antigravity") ?? 0) - Date.now();
		// four calls refused in the same window are one rate limit
		for (let k = 0; k < 4; k++) a.report("antigravity", { ok: false, message: tpm });
		assert.ok(wait() > 11_000 && wait() <= 15_000, `a burst: ${wait()}`);
		// a success resets the streak (the cooldown already open stays)
		a.report("antigravity", { ok: true });
		a.report("claude", { ok: false, message: tpm });
		assert.ok((a.coolingUntil("claude") ?? 0) - Date.now() <= 18_000);
	});

	it("tracks pool caps from harnesses config and validates BB_OPUS_SLOTS", () => {
		const def = loadConfig({ BB_DATA_DIR: "/tmp/bb-slots" });
		assert.equal(def.harnesses.opusSlots, undefined);
		const four = loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_OPUS_SLOTS: "4" });
		assert.equal(four.harnesses.opusSlots, 4);
		const caps = poolCapsFromConfig(defaultHarnessesConfig());
		assert.ok((caps.claude ?? 0) >= 1 && (caps.antigravity ?? 0) >= 1);
		assert.throws(() => loadConfig({ BB_DATA_DIR: "/tmp/bb-slots", BB_OPUS_SLOTS: "0" }));
	});
});
