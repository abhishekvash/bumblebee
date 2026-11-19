/** Fail-closed: (1) stale osv DB → infra_unavailable → gate failure; (2) broken betterleaks → tool_failed → gate failure. */
import { promises as fs } from "node:fs";
import { computeGate } from "../../src/review/gate.ts";
import { betterleaks } from "../../src/scanners/betterleaks.ts";
import { osvScanner } from "../../src/scanners/osv.ts";
import { runScanners } from "../../src/scanners/registry.ts";

const mirror = "/tmp/bb-dry5/mirrors/abhishekvash_bumblebee-sandbox.git";
const { execFileSync } = await import("node:child_process");
const head = execFileSync("git", ["-C", mirror, "rev-parse", "refs/bb/pr/2"], { encoding: "utf8" }).trim();
const base = execFileSync("git", ["-C", mirror, "merge-base", "refs/bb/base/main", head], { encoding: "utf8" }).trim();
const ctx = {
	mirror,
	worktree: "/tmp",
	headSha: head,
	baseSha: base,
	mergeBase: base,
	changedPaths: ["package-lock.json", "src/allowed.ts"],
	baseFiles: {},
};
// (1) stale DB
const db = "/tmp/bb-osv-db";
const old = new Date(Date.now() - 72 * 3600_000);
await fs.utimes(`${db}/.bb-refreshed`, old, old);
const stale = await runScanners(
	[osvScanner({ dbDir: db, maxDbAgeMs: 48 * 3600_000 })],
	{ ...ctx, bin: (n) => n },
	"/tmp/bb-fc1",
);
console.log("stale osv:", stale[0]!.completion, "|", stale[0]!.detail);
console.log("gate:", computeGate(stale, {}).conclusion);
// fresh DB offline scan
const now = new Date();
await fs.utimes(`${db}/.bb-refreshed`, now, now);
const fresh = await runScanners(
	[osvScanner({ dbDir: db, maxDbAgeMs: 48 * 3600_000 })],
	{ ...ctx, bin: (n) => n },
	"/tmp/bb-fc2",
);
console.log("fresh offline osv:", fresh[0]!.completion, fresh[0]!.detail, "findings:", fresh[0]!.findings.length);
// (2) broken betterleaks
const broken = await runScanners([betterleaks], { ...ctx, bin: () => "/nonexistent/betterleaks" }, "/tmp/bb-fc3");
console.log("broken betterleaks:", broken[0]!.completion, "|", broken[0]!.detail?.slice(0, 80));
console.log("gate:", computeGate(broken, {}).conclusion, computeGate(broken, {}).reasons[0]?.slice(0, 120));
