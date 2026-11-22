import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PIPELINE_DEFAULTS, SERVER_DEFAULTS } from "../src/config/constants.ts";
import { cliPaths, hostProcessEnv, initialLogLevel, loadConfig, requireGitHub } from "../src/config/env.ts";
import { loadBaseConfig } from "../src/config/repo-config.ts";

describe("config/env", () => {
	it("applies defaults and never coerces empty strings to 0", () => {
		const cfg = loadConfig({
			BB_DATA_DIR: "/tmp/bb-test",
			BB_PORT: "",
			BB_MAX_UNITS: "",
			BB_NUDGE_UNITS: "   ",
			BB_PLAN_CHARS: "",
			BB_OCR_TIMEOUT_MIN: "",
		});
		assert.equal(cfg.BB_PORT, SERVER_DEFAULTS.port);
		assert.equal(cfg.pipeline.maxUnits, PIPELINE_DEFAULTS.maxUnits);
		assert.equal(cfg.pipeline.nudgeUnits, PIPELINE_DEFAULTS.nudgeUnits);
		assert.equal(cfg.pipeline.planChars, PIPELINE_DEFAULTS.planChars);
		assert.equal(cfg.pipeline.ocrTimeoutMin, undefined);
		assert.equal(cfg.paths.lockDb, "/tmp/bb-test/run/server.lock.db");
		assert.equal(cfg.paths.osvDb, "/tmp/bb-test/osv-db");
		assert.equal(cfg.paths.jevCache, "/tmp/bb-test/jev-cache");
	});

	it("accepts explicit zero where zeroOff is enabled and derives OCR concurrency", () => {
		const cfgSub = loadConfig({ BB_MAX_UNITS: "0", BB_NUDGE_UNITS: "0", BB_OCR_TIMEOUT_MIN: "0" });
		assert.equal(cfgSub.pipeline.maxUnits, 0);
		assert.equal(cfgSub.pipeline.nudgeUnits, 0);
		assert.equal(cfgSub.pipeline.ocrTimeoutMin, 0);
		assert.equal(cfgSub.pipeline.ocrConcurrency, PIPELINE_DEFAULTS.ocrConcurrencySubscription);

		const cfgApi = loadConfig({ OPENAI_RESPONSES_API_KEY: "sk-test", OCR_LLM_EXTRA_HEADERS: "" });
		assert.equal(cfgApi.pipeline.ocrConcurrency, PIPELINE_DEFAULTS.ocrConcurrencyApi);
		assert.equal(cfgApi.pipeline.ocrApiKey, "sk-test");
		assert.equal(cfgApi.pipeline.ocrExtraHeaders, "");
	});

	it("fails fast on invalid booleans, numbers, providers, and wildcard bot login", () => {
		assert.throws(() => loadConfig({ BB_PAUSED: "maybe" }));
		assert.throws(() => loadConfig({ BB_PORT: "0" }));
		assert.throws(() => loadConfig({ BB_PORT: "not-a-port" }));
		assert.throws(() => loadConfig({ BB_DISABLE_PROVIDERS: "openai,bogus" }));
		assert.throws(() => loadConfig({ BB_BOT_LOGIN: "*" }));
		assert.throws(() => requireGitHub(loadConfig({})));
	});

	it("provides lightweight non-throwing helpers for CLI, logger, and host env", () => {
		assert.deepEqual(cliPaths({ BB_DATA_DIR: "/var/bb" }), {
			adminSocket: "/var/bb/run/admin.sock",
			loginSocket: "/var/bb/run/login.sock",
		});
		assert.equal(initialLogLevel({ BB_LOG_LEVEL: "debug" }), "debug");
		assert.equal(initialLogLevel({ BB_LOG_LEVEL: "not-a-level" }), SERVER_DEFAULTS.logLevel);
		assert.equal(hostProcessEnv({ PATH: "relative:/usr/bin:.:/bin", HOME: "/h" }).sanitizedPath, "/usr/bin:/bin");
	});
});

describe("config/repo-config", () => {
	it("warns on unknown top-level keys and scanner names without disabling AI via salvage", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-rc-test-"));
		after(() => rmSync(dir, { recursive: true, force: true }));
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", dir, ...args], {
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
			}).trim();
		execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
		mkdirSync(join(dir, ".bumblebee"), { recursive: true });
		writeFileSync(
			join(dir, ".bumblebee/config.yml"),
			["minSeverity: high", "unknownTopKey: 123", "scanners:", "  opengrep: false", "  madeUpScanner: true"].join("\n"),
		);
		git("add", ".");
		git("commit", "-m", "config");
		const sha = git("rev-parse", "HEAD");

		const loaded = await loadBaseConfig(dir, sha);
		assert.equal(loaded.config.ai, true, "unknown keys must not trigger salvage() and turn AI off");
		assert.equal(loaded.config.minSeverity, "high");
		assert.equal(loaded.config.scanners.opengrep, false);
		assert.ok(loaded.configErrors.some((e) => e.includes("unknownTopKey")));
		assert.ok(loaded.configErrors.some((e) => e.includes("madeUpScanner")));
	});
});
