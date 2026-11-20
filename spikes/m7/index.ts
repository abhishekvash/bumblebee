/** Index build + incremental refresh + search on a real repo (profound-backend, Go). */
import { execFileSync } from "node:child_process";
import { buildSnapshot, loadSnapshot, search } from "../../src/index/embed.ts";

const repo = process.argv[2] ?? `${process.env.HOME}/Projects/Work/profound-backend`;
const mirror = `${repo}/.git`;
const dir = "/tmp/bb-index/" + repo.split("/").pop();
const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const prev = execFileSync("git", ["-C", repo, "rev-parse", "HEAD~20"], { encoding: "utf8" }).trim();
console.log("build @HEAD~20", await buildSnapshot(mirror, prev, dir, { cacheDir: "/tmp/bb-index/cache" }));
console.log("refresh @HEAD  ", await buildSnapshot(mirror, head, dir, { cacheDir: "/tmp/bb-index/cache" }));
const snap = (await loadSnapshot(dir))!;
const t0 = Date.now();
const res = await search(
	snap,
	[
		"retry an HTTP request with exponential backoff",
		"validate a phone number country code",
		"send an email via a template",
	],
	5,
);
console.log(`search 3 queries: ${Date.now() - t0}ms over ${snap.chunks.length} chunks`);
for (const [i, r] of res.entries())
	console.log(
		i,
		r
			.slice(0, 3)
			.map((h) => `${h.file}:${h.start} (${h.p})`)
			.join(" | "),
	);
