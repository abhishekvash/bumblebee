import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { PIPELINE_DEFAULTS, SERVER_DEFAULTS } from "../src/config/constants.ts";
import {
	cliAtlasUrl,
	cliPaths,
	hostProcessEnv,
	initialLogLevel,
	loadConfig,
	requireGitHub,
} from "../src/config/env.ts";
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
		assert.equal(cliAtlasUrl({}), undefined);
		assert.equal(cliAtlasUrl({ BB_ATLAS_URL: "  http://127.0.0.1:8008  " }), "http://127.0.0.1:8008");
	});

	it("parses Atlas/MCP flags, rejects invalid or colliding MCP ports, and keeps Atlas off by default", () => {
		const def = loadConfig({});
		assert.equal(def.atlas.enabled, false);
		assert.equal(def.atlas.mcpEnabled, false);
		assert.equal(def.atlas.mcpHost, "127.0.0.1");
		assert.equal(def.atlas.mcpPort, 8008);

		const on = loadConfig({
			BB_ATLAS_ENABLED: "1",
			BB_MCP_ALLOWED_ORIGINS: "http://localhost:8008, https://atlas.internal",
			BB_MCP_ALLOWED_HOSTS: "atlas.internal, my-box.tailnet.ts",
		});
		assert.equal(on.atlas.enabled, true);
		assert.equal(on.atlas.mcpEnabled, true);
		assert.equal(on.atlas.mcpPort, 8008);
		assert.deepEqual(on.atlas.allowedOrigins, ["http://localhost:8008", "https://atlas.internal"]);
		assert.deepEqual(on.atlas.allowedHosts, ["atlas.internal", "my-box.tailnet.ts"]);

		const noMcp = loadConfig({ BB_ATLAS_ENABLED: "1", BB_MCP_ENABLED: "0", BB_MCP_PORT: "3000" });
		assert.equal(noMcp.atlas.enabled, true);
		assert.equal(noMcp.atlas.mcpEnabled, false);

		assert.throws(() => loadConfig({ BB_MCP_PORT: "80085" }));
		assert.throws(() => loadConfig({ BB_ATLAS_ENABLED: "1", BB_PORT: "3000", BB_MCP_PORT: "3000" }));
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
		assert.equal(loaded.config.description.enabled, true);
		assert.equal(loaded.config.confidence.show, true);
		assert.equal(loaded.config.confidence.autoApprove, false);
		assert.ok(loaded.configErrors.some((e) => e.includes("unknownTopKey")));
		assert.ok(loaded.configErrors.some((e) => e.includes("madeUpScanner")));
	});

	it("applies Zod 4 nested defaults on empty/partial configs and loads base-branch CODEOWNERS (H1)", async () => {
		const fs = await import("node:fs/promises");
		const os = await import("node:os");
		const path = await import("node:path");
		const { execFile } = await import("node:child_process");
		const { promisify } = await import("node:util");
		const exec = promisify(execFile);

		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bb-cfg-desc-"));
		const git = (args: string[]) =>
			exec("git", args, { cwd: tmp, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

		try {
			await git(["init", "-q", "-b", "main"]);
			await git(["config", "user.email", "t@example.com"]);
			await git(["config", "user.name", "Tester"]);
			await fs.mkdir(path.join(tmp, ".github"), { recursive: true });
			await fs.mkdir(path.join(tmp, ".bumblebee"), { recursive: true });
			await fs.writeFile(path.join(tmp, ".bumblebee", "config.yml"), "{}\n");
			await fs.writeFile(path.join(tmp, ".github", "CODEOWNERS"), "* @fallback\n/src/auth/ @sec-team\n");
			await git(["add", "."]);
			await git(["commit", "-q", "-m", "empty config + codeowners"]);
			const { stdout: sha1 } = await git(["rev-parse", "HEAD"]);

			const { parseCodeowners } = await import("../src/review/codeowners.ts");
			const emptyLoaded = await loadBaseConfig(tmp, sha1.trim());
			assert.equal(emptyLoaded.config.description.enabled, true);
			assert.equal(emptyLoaded.config.description.diagram, true);
			assert.equal(emptyLoaded.config.description.humanReview, true);
			assert.equal(emptyLoaded.config.description.respectCodeowners, true);
			assert.equal(emptyLoaded.config.confidence.show, true);
			const parsedOwners = parseCodeowners(emptyLoaded.codeowners ?? "");
			assert.equal(parsedOwners.length, 2);
			assert.equal(parsedOwners[0]?.catchAll, true);
			assert.equal(parsedOwners[1]?.catchAll, false);
			assert.deepEqual(parsedOwners[1]?.owners, ["@sec-team"]);

			await fs.writeFile(path.join(tmp, ".bumblebee", "config.yml"), "description:\n  diagram: false\n");
			await git(["add", ".bumblebee/config.yml"]);
			await git(["commit", "-q", "-m", "partial description config"]);
			const { stdout: sha2 } = await git(["rev-parse", "HEAD"]);

			const partialLoaded = await loadBaseConfig(tmp, sha2.trim());
			assert.equal(partialLoaded.config.description.enabled, true);
			assert.equal(partialLoaded.config.description.diagram, false);
			assert.equal(partialLoaded.config.description.humanReview, true);

			// M-A: typo/invalid subfield inside `description` must not clobber explicit `enabled: false` via salvage
			await fs.writeFile(
				path.join(tmp, ".bumblebee", "config.yml"),
				'description:\n  enabled: false\n  humanPaths: "**/auth/**"\nconfidence:\n  autoApprove: true\n',
			);
			await git(["add", ".bumblebee/config.yml"]);
			await git(["commit", "-q", "-m", "partially invalid description config"]);
			const { stdout: sha3 } = await git(["rev-parse", "HEAD"]);

			const salvagedLoaded = await loadBaseConfig(tmp, sha3.trim());
			assert.equal(salvagedLoaded.config.description.enabled, false);
			assert.equal(salvagedLoaded.config.atlas, false, "salvaged config must fail closed on atlas");
			assert.equal(salvagedLoaded.config.confidence.autoApprove, false, "salvaged config must fail closed on approval");
			assert.ok(salvagedLoaded.configErrors.some((e) => e.includes("description.humanPaths")));

			// Explicit atlas: false opts repo out
			await fs.writeFile(path.join(tmp, ".bumblebee", "config.yml"), "atlas: false\n");
			await git(["add", ".bumblebee/config.yml"]);
			await git(["commit", "-q", "-m", "atlas opt-out"]);
			const { stdout: sha4 } = await git(["rev-parse", "HEAD"]);
			const optOutLoaded = await loadBaseConfig(tmp, sha4.trim());
			assert.equal(optOutLoaded.config.atlas, false);

			// Syntax-invalid YAML fails closed on atlas as well
			await fs.writeFile(path.join(tmp, ".bumblebee", "config.yml"), ":\n  - [\n");
			await git(["add", ".bumblebee/config.yml"]);
			await git(["commit", "-q", "-m", "broken yaml"]);
			const { stdout: sha5 } = await git(["rev-parse", "HEAD"]);
			const brokenLoaded = await loadBaseConfig(tmp, sha5.trim());
			assert.equal(brokenLoaded.config.atlas, false);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});
});
