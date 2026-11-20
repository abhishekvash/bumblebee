import { execFileSync } from "node:child_process";
import { buildSnapshot, loadSnapshot, search } from "../../src/index/embed.ts";

const repo = `${process.env.HOME}/Projects/Work/profound-rep-monorepo`;
const dir = "/tmp/bb-index/profound-rep-monorepo";
const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
console.log("full build", await buildSnapshot(`${repo}/.git`, head, dir, { cacheDir: "/tmp/bb-index/cache" }));
const snap = (await loadSnapshot(dir))!;
const t0 = Date.now();
const r = await search(snap, ["format a date relative to now like '3 days ago'", "debounce a function call"], 5);
console.log(`search 2 queries: ${Date.now() - t0}ms over ${snap.chunks.length} chunks`);
for (const x of r)
	console.log(
		x
			.slice(0, 3)
			.map((h) => `${h.file}:${h.start} (${h.p})`)
			.join(" | "),
	);
