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

const CAT_FILE_TIMEOUT_MS = 5 * 60_000;
const MAX_STDERR_CHARS = 4096;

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
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			p.kill();
			finish(() => reject(new Error(`git cat-file timed out after ${CAT_FILE_TIMEOUT_MS}ms`)));
		}, CAT_FILE_TIMEOUT_MS);
		timer.unref();
		p.stdout.on("data", (c: Buffer) => chunks.push(c));
		p.stderr.on("data", (c: Buffer) => {
			if (err.length < MAX_STDERR_CHARS) err += c.toString().slice(0, MAX_STDERR_CHARS - err.length);
		});
		p.on("error", (e) => finish(() => reject(e)));
		p.on("close", (code, signal) =>
			finish(() =>
				code === 0
					? resolve(Buffer.concat(chunks))
					: reject(new Error(`git cat-file exited ${code ?? signal ?? "unknown"}: ${err.slice(0, 200)}`)),
			),
		);
		p.stdin.on("error", () => undefined);
		p.stdin.end(oids.map((o) => `${o}\n`).join(""));
	});
}
