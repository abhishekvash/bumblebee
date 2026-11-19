/**
 * Live publish test against abhishekvash/bumblebee-sandbox#2 with the gh user token (Check Runs need the App, so the
 * check port is stubbed). Runs the real review task twice in separate processes:
 *   run 1: kill -9 right after the first inline-comment chunk is posted, before the outbox marks it done;
 *   run 2: same SQLite file → resumes → reconciles by marker → no duplicate comments; summary edited in place.
 *
 *   node spikes/m1/publish-live.ts            (driver)
 *   node spikes/m1/publish-live.ts child <crash?>
 */
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadConfig } from "../../src/config/env.ts";
import { PrStateDoc } from "../../src/durable/docs.ts";
import { route } from "../../src/durable/router.ts";
import { Workspace } from "../../src/git/workspace.ts";
import { type GitHubPort, tokenPort } from "../../src/github/client.ts";
import { log } from "../../src/log.ts";
import { Admission } from "../../src/models/admission.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness, ROOT, scannerSettings } from "../../src/server.ts";

const PR = "abhishekvash/bumblebee-sandbox#2";
const DATA = "/tmp/bb-live";
const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
const me = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();

async function child(crash: boolean): Promise<void> {
	const config = loadConfig({ ...process.env, BB_DATA_DIR: DATA });
	const real = tokenPort(token);
	let posted = 0;
	const port: GitHubPort = new Proxy(real, {
		get(target, prop, recv) {
			if (prop === "createCheckRun") return async () => ({ id: 1 });
			if (prop === "updateCheckRun") return async () => undefined;
			if (prop === "findCheckRun") return async () => ({ id: 1, status: "in_progress" });
			if (prop === "createReview")
				return async (...args: unknown[]) => {
					const r = await (target.createReview as (...a: unknown[]) => Promise<{ id: number }>)(...args);
					posted++;
					if (crash && posted === 1) {
						console.log("[crash] after first createReview, before outbox done");
						process.kill(process.pid, "SIGKILL");
					}
					return r;
				};
			const v = Reflect.get(target, prop, recv);
			return typeof v === "function" ? v.bind(target) : v;
		},
	}) as GitHubPort;
	const models = await createBumblebeeModels(config);
	const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
	setServices({
		config,
		log,
		models,
		admission: new Admission(models),
		workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
		scanners: scannerSettings(config, join(ROOT, ".tools")),
		github: () => port,
		botLogin: me,
		settings,
	});
	const harness = await openHarness(await openNodeSqliteStorage(config.paths.db), models);
	harness.resume();
	const st = await harness.snapshot(PrStateDoc, PR, ctx);
	if (!st) {
		const p = await real.pull("abhishekvash", "bumblebee-sandbox", 2);
		await route(
			harness,
			"live-1",
			{
				type: "pr",
				action: "opened",
				snap: {
					installationId: 0,
					pr: PR,
					owner: "abhishekvash",
					repo: "bumblebee-sandbox",
					number: 2,
					headSha: p.headSha,
					baseSha: p.baseSha,
					baseRef: p.baseRef,
					author: p.author,
					authorIsBot: true,
					draft: false,
					title: p.title,
					body: p.body,
				},
			},
			settings,
			ctx,
		);
	}
	const id = (await harness.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
	if (id) {
		const done = await harness.waitForTask(id as never, ctx);
		console.log("outcome", JSON.stringify(done.state.outcome));
	} else console.log("no active review (already finished)");
	await harness.close(ctx);
}

async function driver(): Promise<void> {
	rmSync(DATA, { recursive: true, force: true });
	// clean previous bot comments by me on PR 2 so counts are meaningful
	const gh = tokenPort(token);
	const before = await gh.listReviewComments("abhishekvash", "bumblebee-sandbox", 2);
	for (const c of before.filter((c) => /bb:fp=/.test(c.body)))
		execFileSync("gh", ["api", "-X", "DELETE", `repos/abhishekvash/bumblebee-sandbox/pulls/comments/${c.id}`]);
	const issue = await gh.listIssueComments("abhishekvash", "bumblebee-sandbox", 2);
	for (const c of issue.filter((c) => c.body.includes("bb:summary")))
		execFileSync("gh", ["api", "-X", "DELETE", `repos/abhishekvash/bumblebee-sandbox/issues/comments/${c.id}`]);

	const run = (crash: boolean) => {
		const r = spawnSync(process.execPath, [import.meta.filename, "child", crash ? "crash" : ""], {
			encoding: "utf8",
			env: { ...process.env, BB_LOG_LEVEL: "warn" },
		});
		process.stdout.write(`${r.stdout}${r.stderr}`.replace(/^/gm, "  | "));
		return r.signal;
	};
	const sig = run(true);
	console.log("run1 signal:", sig);
	const mid = (await gh.listReviewComments("abhishekvash", "bumblebee-sandbox", 2)).filter((c) =>
		/bb:fp=/.test(c.body),
	);
	console.log("comments after crash:", mid.length);
	run(false);
	const after = (await gh.listReviewComments("abhishekvash", "bumblebee-sandbox", 2)).filter((c) =>
		/bb:fp=/.test(c.body),
	);
	const summaries = (await gh.listIssueComments("abhishekvash", "bumblebee-sandbox", 2)).filter((c) =>
		c.body.includes("bb:summary"),
	);
	const fps = after.flatMap((c) => /bb:fp=([\w,]+)/.exec(c.body)![1]!.split(","));
	const dup = fps.length !== new Set(fps).size;
	console.log(
		`${!dup && after.length === mid.length ? "PASS" : "FAIL"} no duplicate inline comments after crash+resume (${mid.length} → ${after.length})`,
	);
	console.log(`${summaries.length === 1 ? "PASS" : "FAIL"} exactly one sticky summary (${summaries.length})`);
	// run 3: re-review same head → nothing new posted, summary edited in place
	run(false);
}

if (process.argv[2] === "child") await child(process.argv[3] === "crash");
else await driver();
