/**
 * Tree blob reader shared by the Atlas import graph and the similarity index: one NUL-delimited `ls-tree` (sizes from
 * git metadata, so oversized blobs are skipped before they are read, and unusual path names survive) and batched
 * `git cat-file --batch` reads instead of one `git show` process per file.
 */
import { spawn } from "node:child_process";
import { hostProcessEnv } from "../config/env.ts";
import { git } from "../git/workspace.ts";

export type TreeBlob = { path: string; oid: string; size: number };

/** Every blob in the tree at `sha`. */
export async function listBlobs(mirror: string, sha: string): Promise<TreeBlob[]> {
	const out = await git(mirror, ["ls-tree", "-r", "-l", "-z", sha]);
	const blobs: TreeBlob[] = [];
	for (const rec of out.split("\0")) {
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const [, type, oid, size] = rec.slice(0, tab).trim().split(/\s+/);
		if (type !== "blob" || !oid) continue;
		blobs.push({ path: rec.slice(tab + 1), oid, size: Number(size) });
	}
	return blobs;
}

const GROUP_BYTES = 32 << 20;

/** Reads the blobs' texts in groups of ≤32 MiB, one `git cat-file --batch` process per group. */
export async function readBlobs(
	mirror: string,
	blobs: readonly TreeBlob[],
	onBlob: (b: TreeBlob, text: string) => void | Promise<void>,
): Promise<void> {
	for (let i = 0; i < blobs.length;) {
		const group: TreeBlob[] = [];
		let bytes = 0;
		for (; i < blobs.length; i++) {
			const b = blobs[i];
			if (!b || (group.length > 0 && bytes + b.size > GROUP_BYTES)) break;
			bytes += b.size;
			group.push(b);
		}
		const buf = await catFileBatch(
			mirror,
			group.map((b) => b.oid),
		);
		let off = 0;
		for (const b of group) {
			const nl = buf.indexOf(10, off);
			if (nl < 0) break;
			const m = / blob (\d+)$/.exec(buf.subarray(off, nl).toString("latin1"));
			off = nl + 1;
			if (!m) continue; // "<oid> missing"
			const n = Number(m[1]);
			await onBlob(b, buf.subarray(off, off + n).toString("utf8"));
			off += n + 1;
		}
	}
}

function catFileBatch(mirror: string, oids: readonly string[]): Promise<Buffer> {
	const host = hostProcessEnv();
	return new Promise((resolve, reject) => {
		const p = spawn("git", ["-c", "core.quotepath=off", "--no-pager", "cat-file", "--batch"], {
			cwd: mirror,
			env: {
				PATH: host.path,
				HOME: host.home,
				GIT_TERMINAL_PROMPT: "0",
				GIT_CONFIG_NOSYSTEM: "1",
				LC_ALL: "C",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		const chunks: Buffer[] = [];
		let err = "";
		p.stdout.on("data", (c: Buffer) => chunks.push(c));
		p.stderr.on("data", (c: Buffer) => {
			err += c.toString();
		});
		p.on("error", reject);
		p.on("close", (code) =>
			code === 0
				? resolve(Buffer.concat(chunks))
				: reject(new Error(`git cat-file exited ${code}: ${err.slice(0, 200)}`)),
		);
		p.stdin.on("error", () => undefined);
		p.stdin.end(oids.map((o) => `${o}\n`).join(""));
	});
}
