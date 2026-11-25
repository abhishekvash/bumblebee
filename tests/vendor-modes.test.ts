import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config/env.ts";
import { buildRoles } from "../src/models/index.ts";
import { ocrMode } from "../src/review/ocr-review.ts";

const base = { BB_DATA_DIR: "/tmp/bb-modes" };
const chain = (env: Record<string, string>, role: "hunt" | "check" | "design" | "atlas") =>
	buildRoles(loadConfig({ ...base, ...env }).models)[role].chain.map((r) => r.provider);
const ocrOf = (env: Record<string, string>) => {
	const c = loadConfig({ ...base, ...env });
	return { mode: ocrMode(c.pipeline.ocrApiKey ? { apiKey: c.pipeline.ocrApiKey } : {}), key: c.pipeline.ocrApiKey };
};

describe("vendor modes: BB_ANTHROPIC_MODE and BB_OPENAI_MODE pick each vendor's route", () => {
	it("auto (the default) keeps today's behaviour: login first, the key as a fallback", () => {
		assert.deepEqual(chain({}, "hunt"), ["claude-code", "anthropic"]);
		assert.deepEqual(chain({}, "check"), ["openai-codex", "openai"]);
		assert.deepEqual(chain({}, "design"), ["openai-codex"]);
		assert.deepEqual(chain({}, "atlas"), ["claude-code"]);
		// OCR goes to the API only on its own key
		assert.deepEqual(ocrOf({ OPENAI_API_KEY: "sk-o" }), { mode: "login", key: undefined });
		assert.deepEqual(ocrOf({ OPENAI_RESPONSES_API_KEY: "sk-r" }), { mode: "api", key: "sk-r" });
	});

	it("subscription never uses a paid key, even when one is set", () => {
		const env = {
			BB_ANTHROPIC_MODE: "subscription",
			BB_OPENAI_MODE: "subscription",
			ANTHROPIC_API_KEY: "sk-a",
			OPENAI_API_KEY: "sk-o",
			OPENAI_RESPONSES_API_KEY: "sk-r",
		};
		assert.deepEqual(chain(env, "hunt"), ["claude-code"]);
		assert.deepEqual(chain(env, "check"), ["openai-codex"]);
		assert.deepEqual(chain(env, "design"), ["openai-codex"]);
		assert.deepEqual(ocrOf(env), { mode: "login", key: undefined });
	});

	it("api uses only the key, for every role of that vendor (OCR included)", () => {
		const env = { BB_ANTHROPIC_MODE: "api", BB_OPENAI_MODE: "api", ANTHROPIC_API_KEY: "sk-a", OPENAI_API_KEY: "sk-o" };
		assert.deepEqual(chain(env, "hunt"), ["anthropic"]);
		assert.deepEqual(chain(env, "atlas"), ["anthropic"]);
		assert.deepEqual(chain(env, "check"), ["openai"]);
		assert.deepEqual(chain(env, "design"), ["openai"]);
		assert.deepEqual(ocrOf(env), { mode: "api", key: "sk-o" });
		// OCR on the API gets a home of Bumblebee's own, unless BB_OCR_HOME names one
		assert.equal(loadConfig({ ...base, ...env }).pipeline.ocrHome, "/tmp/bb-modes/ocr-api-home");
		assert.equal(loadConfig({ ...base, ...env, BB_OCR_HOME: "/srv/ocr" }).pipeline.ocrHome, "/srv/ocr");
		assert.equal(loadConfig({ ...base, BB_OPENAI_MODE: "subscription" }).pipeline.ocrHome, undefined);
		// a separate OCR key still wins
		assert.deepEqual(ocrOf({ ...env, OPENAI_RESPONSES_API_KEY: "sk-r" }), { mode: "api", key: "sk-r" });
		// an explicit design provider still wins over the mode
		assert.deepEqual(chain({ ...env, BB_DESIGN_PROVIDER: "openai-codex" }, "design"), ["openai-codex"]);
	});

	it("api without its key fails at config load, naming what's missing", () => {
		assert.throws(
			() => loadConfig({ ...base, BB_ANTHROPIC_MODE: "api" }),
			/BB_ANTHROPIC_MODE=api needs ANTHROPIC_API_KEY/,
		);
		assert.throws(() => loadConfig({ ...base, BB_OPENAI_MODE: "api" }), /BB_OPENAI_MODE=api needs OPENAI_API_KEY/);
		assert.throws(() => loadConfig({ ...base, BB_OPENAI_MODE: "sometimes" }));
	});
});
