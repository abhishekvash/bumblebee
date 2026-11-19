/**
 * M1 webhook/router test: signed deliveries → durable routing, against a real Harness (MemoryStorage).
 * No GitHub calls: reviews are held in their debounce sleep (debounce = 10 min) so we can observe slots/aborts.
 */
import { createHmac } from "node:crypto";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Hono } from "hono";
import { loadConfig } from "../../src/config/env.ts";
import { PrStateDoc, SlotsDoc } from "../../src/durable/docs.ts";
import { GitHubApp } from "../../src/github/app.ts";
import { mountWebhooks } from "../../src/github/webhooks.ts";
import { log } from "../../src/log.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness } from "../../src/server.ts";

process.env.BB_DEBOUNCE_ALL = "1";
const SECRET = "test-secret";
const settings = { maxReviews: 2, paused: false, debounceMs: 600_000 };
setServices({ config: loadConfig({ BB_DATA_DIR: "/tmp/bb-wh" }), log, settings, botLogin: "bumblebee[bot]" } as never);
const { Harness, createRegistry, defineExtension } = await import("@earendil-works/pi-durable");
const { ALL_TASKS } = await import("../../src/server.ts");
const reg = createRegistry();
reg.install(defineExtension({ name: "bb.tasks", tasks: ALL_TASKS }));
const harness = await Harness.open(
	new MemoryStorage(),
	{
		models: createModels() as never,
		registry: reg,
		onReport: (r) =>
			console.log(
				"REPORT",
				r.kind,
				((r as { error?: { stack?: string } }).error?.stack ?? "").split("\n").slice(0, 5).join(" | "),
			),
	},
	ctx,
);
harness.resume();
const app = new GitHubApp({ appId: "1", privateKey: "x", webhookSecret: SECRET });
const http = new Hono();
mountWebhooks(http, {
	app,
	harness,
	settings: () => settings,
	mention: "@bumblebee",
	botLogin: "bumblebee[bot]",
	log,
	context: ctx,
});

let n = 0;
async function send(
	event: string,
	payload: unknown,
	opts: { delivery?: string; badSig?: boolean } = {},
): Promise<number> {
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
}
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
const results: [string, boolean, string][] = [];
const reports: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
	results.push([name, ok, detail]);
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};
const state = (k: string) => harness.snapshot(PrStateDoc, k, ctx);
const slots = () => harness.snapshot(SlotsDoc, ctx);
const settle = () => new Promise((r) => setTimeout(r, 300));

check(
	"bad signature → 401",
	(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { badSig: true })) === 401,
);
check(
	"opened → 202",
	(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { delivery: "fixed-1" })) === 202,
);
check(
	"duplicate delivery → 200, no new generation",
	(await send("pull_request", { action: "opened", ...pr(1, "a1") }, { delivery: "fixed-1" })) === 200 &&
		(await state("acme/api#1"))?.generation === 1,
);
await send("pull_request", { action: "opened", ...pr(2, "b1") });
await send("pull_request", { action: "opened", ...pr(3, "c1") });
await settle();
let sl = await slots();
check(
	"2 slots held, PR 3 waiting",
	Object.keys(sl!.held).length === 2 && sl!.waiting.some((w) => w.pr === "acme/api#3"),
	JSON.stringify(sl),
);
const firstTask = (await state("acme/api#1"))!.active!.taskId;
await send("pull_request", { action: "synchronize", ...pr(1, "a2") });
await send("pull_request", { action: "synchronize", ...pr(1, "a3") });
await settle();
await settle();
const s1 = await state("acme/api#1");
const insp = await harness.inspect(ctx);
const live = new Set(insp.tasks.map((t) => t.record.id as number));
check("pushes supersede: old task aborted", !live.has(firstTask), `old=${firstTask} live=${[...live]}`);
check(
	"coalesced to latest head",
	s1!.headSha === "a3" && s1!.generation === 3,
	JSON.stringify({ g: s1!.generation, head: s1!.headSha, active: s1!.active, pending: s1!.pending }),
);
sl = await slots();
check("no slot leak after supersede", Object.keys(sl!.held).length <= 2, JSON.stringify(sl));
await send("pull_request", { action: "converted_to_draft", ...pr(2, "b1", { draft: true }) });
await settle();
check(
	"draft: pending cleared, review aborted",
	(await state("acme/api#2"))!.draft === true && (await state("acme/api#2"))!.pending === null,
);
await send("pull_request", { action: "closed", ...pr(3, "c1", { merged: false }) });
await settle();
check(
	"closed PR is not reviewed",
	(await state("acme/api#3"))!.closed && !(await slots())!.waiting.some((w) => w.pr === "acme/api#3"),
);
check("ignored event → 200", (await send("issues", { action: "opened", installation: { id: 7 } })) === 200);
check(
	"bot's own comment ignored",
	(await send("issue_comment", {
		action: "created",
		installation: { id: 7 },
		repository: { full_name: "acme/api" },
		issue: { number: 1, pull_request: {} },
		comment: { id: 5, body: "@bumblebee review", user: { login: "bumblebee[bot]", type: "Bot" } },
	})) === 200,
);
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
await harness.close(ctx);
process.exit(failed.length ? 1 : 0);
