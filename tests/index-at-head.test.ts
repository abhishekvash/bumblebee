import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildSnapshot, chunkFile, indexRows, loadSnapshot, type SearchIndex, snapshotAt } from "../src/index/embed.ts";

const dims = 8;
const config = {
	model: "test-embed",
	dims,
	decisionModel: "gemini-decision-1",
	baseUrl: "https://generativelanguage.googleapis.com",
	dailyCalls: 5000,
	maxChunks: 10_000,
	cacheMaxBytes: 1 << 30,
};
const root = mkdtempSync(join(tmpdir(), "bb-index-at-head-"));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo");
const cacheDir = join(root, "cache");
const dir = join(root, "index");
const git = (...args: string[]) =>
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

/** Each file version gets its own one-hot vector, cached up front: nothing is embedded, and a misplaced row shows. */
const vectorOf = new Map<string, number>();
function cache(path: string, text: string) {
	const slot = vectorOf.size % dims;
	vectorOf.set(`${path}@${text}`, slot);
	const v = new Float32Array(dims);
	v[slot] = 1;
	for (const c of chunkFile(path, text, config.model, dims)) {
		mkdirSync(join(cacheDir, c.hash.slice(0, 2)), { recursive: true });
		writeFileSync(join(cacheDir, c.hash.slice(0, 2), `${c.hash}.f32`), Buffer.from(v.buffer));
	}
}
function commit(files: Record<string, string | null>, message: string): string {
	for (const [p, text] of Object.entries(files)) {
		if (text === null) git("rm", "-q", p);
		else {
			writeFileSync(join(repo, p), text);
			cache(p, text);
			git("add", p);
		}
	}
	git("commit", "-q", "-m", message);
	return git("rev-parse", "HEAD");
}
const fn = (name: string, body = "input.trim()") =>
	`export function ${name}(input: string): string {\n\treturn ${body}.toLowerCase() + "${name}";\n}\n`;
/** path → the commit its rows are read at, and the vector slot of each row (all rows of a file share one). */
function view(index: SearchIndex) {
	const out = new Map<string, { sha: string; slot: number }>();
	for (const r of indexRows(index)) {
		const v = r.matrix.subarray(r.at, r.at + dims);
		out.set(r.chunk.path, { sha: r.sha, slot: v.indexOf(Math.max(...v)) });
	}
	return out;
}

describe("the design index as a PR's review sees it", () => {
	mkdirSync(repo);
	git("init", "-q", "-b", "main");
	const fork = commit(
		{ "a.ts": fn("kept"), "gone.ts": fn("deletedLater"), "edited.ts": fn("edited") },
		"main before the PR",
	);
	// the stacked PR: its parent adds code, then it deletes a file, edits one and adds its own
	git("checkout", "-q", "-b", "pr");
	commit({ "parent.ts": fn("fromParentPr") }, "parent PR");
	const head = commit(
		{ "gone.ts": null, "edited.ts": fn("edited", "input.trimEnd()"), "own.ts": fn("ownNewCode") },
		"this PR",
	);
	// main moves on after the PR branched: a new helper, and a change to a file the PR doesn't touch
	git("checkout", "-q", "main");
	const mainNow = commit({ "helper.ts": fn("newMainHelper"), "a.ts": fn("kept", "input.trimStart()") }, "main later");

	it("sees main as it is now plus the PR's changes, and nothing the PR deleted", async () => {
		await buildSnapshot(repo, mainNow, dir, { cacheDir, config });
		const at = await snapshotAt(dir, repo, head, { cacheDir, config });
		assert.ok(at && "base" in at, "an overlay");
		const v = view(at);
		assert.deepEqual([...v.keys()].sort(), ["a.ts", "edited.ts", "helper.ts", "own.ts", "parent.ts"]);
		// main's newer files keep main's version; the PR's files are read at its head
		assert.equal(v.get("helper.ts")?.sha, mainNow);
		assert.equal(v.get("a.ts")?.sha, mainNow);
		for (const p of ["edited.ts", "own.ts", "parent.ts"]) assert.equal(v.get(p)?.sha, head, p);
		// each row carries its own file version's vector (no misaligned copy)
		assert.equal(v.get("a.ts")?.slot, vectorOf.get(`a.ts@${fn("kept", "input.trimStart()")}`));
		assert.equal(v.get("edited.ts")?.slot, vectorOf.get(`edited.ts@${fn("edited", "input.trimEnd()")}`));
		assert.equal(v.get("own.ts")?.slot, vectorOf.get(`own.ts@${fn("ownNewCode")}`));
		// the shared snapshot is untouched
		const shared = await loadSnapshot(dir);
		assert.equal(shared?.sha, mainNow);
		assert.ok(shared?.chunks.some((c) => c.path === "gone.ts"));
		assert.ok(fork);
	});

	it("is the shared snapshot itself when the head is what it indexed", async () => {
		const at = await snapshotAt(dir, repo, mainNow, { cacheDir, config });
		assert.ok(at && !("base" in at));
		assert.equal(at.sha, mainNow);
	});

	it("is nothing at all before the first build", async () => {
		assert.equal(await snapshotAt(join(root, "none"), repo, head, { cacheDir, config }), undefined);
	});
});
