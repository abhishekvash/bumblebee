/**
 * `bumblebee review owner/repo#n --dry-run [--show-prompt] [--no-ai]`
 *
 * Runs the full durable pipeline in-process (MemoryStorage) against a real PR, reading GitHub with a token
 * (GH_TOKEN or `gh auth token`) and CAPTURING every write instead of posting it. Prints findings, the rendered
 * review comments, the sticky summary, and the Check Run. Credentials: BB_DATA_DIR/auth/pi-auth.json
 * (or ~/.pi/agent/auth.json as a read-only copy for local runs).
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { loadConfig } from "./config/env.ts";
import { parsePrKey } from "./durable/docs.ts";
import { route } from "./durable/router.ts";
import { Workspace } from "./git/workspace.ts";
import { tokenPort } from "./github/client.ts";
import { isBotUser } from "./github/events.ts";
import { log } from "./log.ts";
import { Admission } from "./models/admission.ts";
import { createBumblebeeModels } from "./models/index.ts";
import { setServices } from "./runtime.ts";
import { openHarness, ROOT, scannerSettings } from "./server.ts";

export type DryRunCapture = { event: string; data: unknown }[];

export async function dryRun(
	prArg: string,
	opts: { showPrompt: boolean; noAi: boolean; quiet?: boolean },
): Promise<{ capture: DryRunCapture; result: unknown }> {
	const { owner, repo, number } = parsePrKey(prArg);
	const dataDir = process.env.BB_DATA_DIR ?? mkdtempSync(join(tmpdir(), "bb-dry-"));
	process.env.BB_DATA_DIR = dataDir;
	const config = loadConfig({ ...process.env, BB_DATA_DIR: dataDir });
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });
	if (!existsSync(config.paths.credentials) && existsSync(join(homedir(), ".pi/agent/auth.json")))
		copyFileSync(join(homedir(), ".pi/agent/auth.json"), config.paths.credentials);
	const token = process.env.GH_TOKEN ?? execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
	const gh = tokenPort(token);
	const models = await createBumblebeeModels(config);
	const capture: DryRunCapture = [];
	const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
	const toolsDir = process.env.BB_TOOLS_DIR ?? (existsSync(join(ROOT, ".tools")) ? join(ROOT, ".tools") : undefined);
	setServices({
		config,
		log,
		models,
		admission: new Admission(models),
		workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
		scanners: scannerSettings(config, toolsDir),
		github: () => gh,
		botLogin: "*",
		settings,
		dryRun: { showPrompt: opts.showPrompt, sink: (event, data) => capture.push({ event, data }) },
	});
	const harness = await openHarness(new MemoryStorage(), models);
	harness.resume();
	const p = await gh.pull(owner, repo, number);
	const out = await route(
		harness,
		`dry-${Date.now()}`,
		{
			type: "pr",
			action: "opened",
			snap: {
				installationId: 0,
				pr: prArg,
				owner,
				repo,
				number,
				headSha: p.headSha,
				baseSha: p.baseSha,
				baseRef: p.baseRef,
				author: p.author,
				authorIsBot: isBotUser({ login: p.author, type: p.authorType }) || opts.noAi,
				draft: false,
				title: p.title,
				body: p.body,
			},
		},
		settings,
		ctx,
	);
	const taskId = (await harness.snapshot((await import("./durable/docs.ts")).PrStateDoc, prArg, ctx))?.active?.taskId;
	if (!taskId) throw new Error(`no review started: ${JSON.stringify(out)}`);
	const settled = await harness.waitForTask(taskId as never, ctx);
	await harness.close(ctx);
	return { capture, result: settled.state.outcome };
}
