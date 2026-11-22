/**
 * M0 durable spike driver. `node spikes/durable-toy/run.ts` runs every scenario and prints PASS/FAIL.
 * Child mode (`run.ts child <step> <db>`) is used for kill -9 scenarios.
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { applyAborts, GH_FILE, ghList, openHarness, PrStateDoc, recoverOnBoot, route, SlotsDoc } from "./toy.ts";

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

async function settle(harness: Awaited<ReturnType<typeof openHarness>>): Promise<void> {
	harness.resume();
	await harness.waitForIdle(ctx);
}

function fresh(db: string) {
	for (const f of [db, `${db}-wal`, `${db}-shm`, GH_FILE]) rmSync(f, { force: true });
}

async function inProcess(): Promise<void> {
	const db = "/tmp/bb-toy-a.sqlite";
	fresh(db);
	const h = await openHarness(db, ctx);
	h.resume();

	// 3 PRs, 2 slots → c waits
	for (const [d, pr, sha] of [
		["d1", "a", "a1"],
		["d2", "b", "b1"],
		["d3", "c", "c1"],
	] as const) {
		const r = await route(h, { delivery: d, pr, kind: "push", headSha: sha }, ctx);
		await applyAborts(h, r.abort, ctx);
	}
	let slots = await h.snapshot(SlotsDoc, ctx);
	check(
		"slots cap respected",
		Object.keys(slots!.held).length === 2 && slots!.waiting.length === 1,
		JSON.stringify(slots),
	);

	// duplicate delivery
	const dup = await route(h, { delivery: "d1", pr: "a", kind: "push", headSha: "a1" }, ctx);
	check("duplicate delivery ignored", dup.duplicate);

	// rapid pushes on a: supersede while running/debouncing
	for (const [d, sha] of [
		["d4", "a2"],
		["d5", "a3"],
	] as const) {
		const r = await route(h, { delivery: d, pr: "a", kind: "push", headSha: sha }, ctx);
		await applyAborts(h, r.abort, ctx);
	}
	// command on c should jump ahead of a's re-queue
	await route(h, { delivery: "d6", pr: "c", kind: "command" }, ctx);
	slots = await h.snapshot(SlotsDoc, ctx);
	check(
		"command jumps queue",
		slots!.waiting[0]?.pr === "c" || Object.values(slots!.held).includes("c"),
		JSON.stringify(slots),
	);

	// close b mid-flight
	const rc = await route(h, { delivery: "d7", pr: "b", kind: "close" }, ctx);
	await applyAborts(h, rc.abort, ctx);

	await settle(h);
	const posts = ghList();
	const aPosts = posts.filter((p) => p.pr === "a");
	check("a reviewed once, at latest sha", aPosts.length === 1 && aPosts[0]!.sha === "a3", JSON.stringify(aPosts));
	check(
		"closed b not published",
		posts.every((p) => p.pr !== "b"),
		JSON.stringify(posts),
	);
	check(
		"c reviewed",
		posts.some((p) => p.pr === "c"),
	);
	const a = await h.snapshot(PrStateDoc, "a", ctx);
	check("a lastReviewedSha advanced by CAS", a?.lastReviewedSha === "a3" && a.active === null, JSON.stringify(a));
	slots = await h.snapshot(SlotsDoc, ctx);
	check("no leaked slots", Object.keys(slots!.held).length === 0 && slots!.waiting.length === 0, JSON.stringify(slots));
	await h.close(ctx);
}

/** Child process body for crash scenarios. */
async function child(step: string, db: string): Promise<void> {
	const h = await openHarness(db, ctx);
	if (step === "boot") {
		const rec = await recoverOnBoot(h, ctx);
		console.log(`[boot] recovered ${JSON.stringify(rec)}`);
		await settle(h);
	} else if (step === "push") {
		h.resume();
		const r = await route(h, { delivery: "k1", pr: "x", kind: "push", headSha: "x1" }, ctx);
		await applyAborts(h, r.abort, ctx);
		await settle(h);
	} else if (step === "push-then-crash-before-abort") {
		h.resume();
		await route(h, { delivery: "k1", pr: "x", kind: "push", headSha: "x1" }, ctx);
		await new Promise((r) => setTimeout(r, 450)); // let it get past debounce into work
		const r = await route(h, { delivery: "k2", pr: "x", kind: "push", headSha: "x2" }, ctx);
		console.log(`[crash] after route commit, before abortTask(${r.abort.join(",")})`);
		process.kill(process.pid, "SIGKILL");
	}
	await h.close(ctx);
}

function runChild(step: string, db: string, env: Record<string, string> = {}): number | null {
	const res = spawnSync(process.execPath, [import.meta.filename, "child", step, db], {
		env: { ...process.env, ...env },
		encoding: "utf8",
	});
	process.stdout.write(res.stdout.replace(/^/gm, "    | "));
	if (res.stderr.trim()) process.stdout.write(res.stderr.replace(/^/gm, "    ! "));
	return res.status ?? (res.signal === "SIGKILL" ? -9 : null);
}

async function crashScenarios(): Promise<void> {
	const db = "/tmp/bb-toy-b.sqlite";

	// (b) crash during work → resumes and publishes once
	fresh(db);
	runChild("push", db, { CRASH_AT: "mid_work" });
	runChild("boot", db);
	check(
		"crash mid-work: resumed and published once",
		ghList().filter((p) => p.pr === "x").length === 1,
		JSON.stringify(ghList()),
	);

	// (c) crash right after GitHub post, before outbox marked done → reconcile, no duplicate
	fresh(db);
	runChild("push", db, { CRASH_AT: "after_post" });
	const afterCrash = ghList().length;
	runChild("boot", db);
	check("crash after post: no duplicate review", afterCrash === 1 && ghList().length === 1, JSON.stringify(ghList()));

	// (a') crash between route commit and abortTask → boot re-aborts superseded active, latest sha reviewed
	fresh(db);
	runChild("push-then-crash-before-abort", db, { BB_WORK_MS: "5000" });
	runChild("boot", db);
	const xs = ghList().filter((p) => p.pr === "x");
	check(
		"crash before abort: superseded run never publishes, latest reviewed",
		xs.length === 1 && xs[0]!.sha === "x2",
		JSON.stringify(xs),
	);
}

if (process.argv[2] === "child") {
	await child(process.argv[3]!, process.argv[4]!);
} else {
	await inProcess();
	await crashScenarios();
	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	process.exit(failed.length === 0 ? 0 : 1);
}
