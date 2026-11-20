/** Debug: run one reviewer subagent on sandbox PR #1 and dump its transcript. */

import { execFileSync } from "node:child_process";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	createRegistry,
	defineExtension,
	defineTask,
	Harness,
	MemoryStorage,
	type Tx,
} from "@earendil-works/pi-durable";
import { reviewerInput, reviewerInstructions } from "../../src/agents/prompts.ts";
import { runSubagent } from "../../src/agents/subagent.ts";
import { loadConfig } from "../../src/config/env.ts";
import { Workspace } from "../../src/git/workspace.ts";
import { log } from "../../src/log.ts";
import { Admission } from "../../src/models/admission.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";
import { setServices } from "../../src/runtime.ts";

const config = loadConfig({ ...process.env, BB_DATA_DIR: "/tmp/bb-dry3" });
const models = await createBumblebeeModels(config);
setServices({
	config,
	log,
	models,
	admission: new Admission(models),
	workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
	scanners: {} as never,
	github: () => ({}) as never,
	botLogin: "*",
	settings: { maxReviews: 1, paused: false, debounceMs: 0 },
});
const mirror = "/tmp/bb-dry3/mirrors/abhishekvash_bumblebee-sandbox.git";
const wt = "/tmp/bb-dbg-wt";
execFileSync("rm", ["-rf", wt]);
execFileSync("git", ["-C", mirror, "worktree", "add", "-f", "--detach", wt, "refs/bb/pr/1"]);
const diff = execFileSync("git", ["-C", mirror, "diff", "refs/bb/base/main...refs/bb/pr/1", "--", "src/app.ts"], {
	encoding: "utf8",
});
let out: unknown;
const T = defineTask<null, { phase: "go" }, null>({
	name: "dbg",
	version: 1,
	initial: () => ({ phase: "go" }),
	phases: {
		go: async (_t, rt, c) => {
			out = await runSubagent(
				rt,
				{
					key: "x",
					tier: (process.env.DBG_TIER ?? "batch") as "batch",
					instructions: reviewerInstructions({ ruleGroup: "(none)" }),
					input: reviewerInput({ title: "t", body: "", files: ["src/app.ts"], diff }),
					worktree: wt,
					allowedPaths: new Set(["src/app.ts"]),
				},
				c,
			);
			await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), c);
		},
	},
	abort: (_t, rt, c) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c),
});
const reg = createRegistry();
reg.install(defineExtension({ name: "d", tasks: [T] }));
const { ReviewerTools } = await import("../../src/agents/tools.ts");
reg.install(ReviewerTools);
reg.install((await import("../../src/agents/codemode.ts")).REVIEWER_CODEMODE);
const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, ctx);
const root = await h.root(ctx);
const id = await root.commit((tx: Tx) => tx.createTask(T, null, { ownership: { kind: "conversation" } }), ctx);
h.resume();
await h.waitForTask(id, ctx);
console.log(JSON.stringify(out, null, 1).slice(0, 3000));
// dump child conversation transcripts
const insp = await h.inspect(ctx);
void insp;
for (let cid = 1; cid < 60; cid++) {
	const conv = await h.conversation(cid as never, ctx).catch(() => undefined);
	if (!conv || cid === 0) continue;
	const page = await conv.entries({ order: "ascending" }, 50, undefined, ctx).catch(() => undefined);
	if (!page || page.items.length === 0) continue;
	console.log(`--- conversation ${cid}`);
	for (const e of page.items) {
		const m =
			(
				e as {
					model?: {
						role: string;
						content: unknown;
						stopReason?: string;
						errorMessage?: string;
						tools?: { name: string }[];
					}[];
				}
			).model ?? [];
		for (const x of m) {
			if (x.role === "system")
				console.log("SYSTEM tools:", JSON.stringify((x as { tools?: unknown }).tools ?? Object.keys(x)).slice(0, 400));
			else if (Array.isArray(x.content))
				for (const c of x.content as { type: string; text?: string; name?: string }[])
					console.log(
						x.role,
						c.type,
						(c.text ?? c.name ?? "").slice(0, 400),
						c.type === "toolCall" ? JSON.stringify((c as { arguments?: unknown }).arguments).slice(0, 500) : "",
					);
			else console.log(x.role, String(x.content).slice(0, 200));
			if (x.stopReason) console.log("  stop", x.stopReason, x.errorMessage ?? "");
		}
	}
}
await h.close(ctx);
