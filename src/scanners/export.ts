/**
 * Shared target handling for scanners that compare HEAD against MERGE-BASE on the same files:
 *   - `regularFiles`: head targets are regular files inside the checkout (no symlinks out, no directories);
 *   - `exportBase`: the merge-base copy of each head path, following renames, written under the head path.
 * A path that exists at base but cannot be read is an error, never "absent": a lost baseline would turn
 * pre-existing findings into new (blocking) ones.
 */
import { promises as fs } from "node:fs";
import { join, sep } from "node:path";
import { errorMessage } from "../core/errors.ts";
import { must } from "../core/must.ts";
import { git } from "../git/workspace.ts";

/**
 * Changed paths that are regular files inside `root` (lstat, and the real path stays inside the checkout). Checkouts
 * use `core.symlinks=false`, so a symlink committed in the PR is a plain file holding the link text on disk: those
 * are recognised from the worktree's index (mode 120000) and skipped, so a link's target text is never scanned.
 */
export async function regularFiles(root: string, files: readonly string[]): Promise<string[]> {
	const realRoot = await fs.realpath(root).catch(() => root);
	const links = await committedSymlinks(root, files);
	const out: string[] = [];
	for (const f of files) {
		if (links.has(f)) continue;
		if (f.startsWith("/") || f.split("/").includes("..")) continue;
		const abs = join(root, f);
		const st = await fs.lstat(abs).catch(() => undefined);
		if (!st?.isFile()) continue;
		const real = await fs.realpath(abs).catch(() => undefined);
		if (real?.startsWith(realRoot + sep)) out.push(f);
	}
	return out;
}

/** Paths among `files` that the checkout's index records as symlinks (mode 120000). */
async function committedSymlinks(root: string, files: readonly string[]): Promise<Set<string>> {
	if (files.length === 0) return new Set();
	const out = await git(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...files]).catch(() => "");
	const links = new Set<string>();
	for (const entry of out.split("\0")) {
		const tab = entry.indexOf("\t");
		if (tab > 0 && entry.startsWith("120000 ")) links.add(entry.slice(tab + 1));
	}
	return links;
}

/** new path → old path for renames between `from` and `to` (same `-M` detection as the PR diff). */
async function renames(mirror: string, from: string, to: string): Promise<Map<string, string>> {
	const parts = (await git(mirror, ["diff", "--name-status", "-z", "-M", `${from}..${to}`])).split("\0");
	const m = new Map<string, string>();
	for (let i = 0; i < parts.length;) {
		const status = parts[i++];
		if (!status) break;
		if (status.startsWith("R") || status.startsWith("C")) {
			const oldPath = must(parts[i++], "git diff -z rename missing old path");
			const newPath = must(parts[i++], "git diff -z rename missing new path");
			if (status.startsWith("R")) m.set(newPath, oldPath);
		} else i++;
	}
	return m;
}

/**
 * Write the merge-base version of each head path into `root` (at the head path, so results compare by path).
 * Returns the head paths written; paths with no base blob (new files, base symlinks) are skipped.
 */
export async function exportBase(
	ctx: { readonly mirror: string; readonly mergeBase: string; readonly headSha: string },
	files: readonly string[],
	root: string,
): Promise<{ files: string[] } | { error: string }> {
	if (files.length === 0) return { files: [] };
	try {
		const ren = await renames(ctx.mirror, ctx.mergeBase, ctx.headSha);
		const src = new Map(files.map((f) => [f, ren.get(f) ?? f]));
		const wanted = new Set(src.values());
		const blobs = new Map<string, string>();
		const ls = await git(ctx.mirror, [
			"--literal-pathspecs",
			"ls-tree",
			"-r",
			"-z",
			"--full-tree",
			ctx.mergeBase,
			"--",
			...wanted,
		]);
		for (const entry of ls.split("\0")) {
			const tab = entry.indexOf("\t");
			if (tab < 0) continue;
			const [mode, type, oid] = entry.slice(0, tab).split(" ");
			const path = entry.slice(tab + 1);
			if (type === "blob" && mode !== "120000" && oid && wanted.has(path)) blobs.set(path, oid);
		}
		const out: string[] = [];
		for (const [head, base] of src) {
			const oid = blobs.get(base);
			if (oid === undefined) continue;
			const content = await git(ctx.mirror, ["cat-file", "blob", oid]);
			await fs.mkdir(join(root, head, ".."), { recursive: true });
			await fs.writeFile(join(root, head), content);
			out.push(head);
		}
		return { files: out };
	} catch (e: unknown) {
		return { error: `baseline export failed: ${errorMessage(e).slice(0, 300)}` };
	}
}
