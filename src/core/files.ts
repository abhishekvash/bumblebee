/**
 * File classification, worktree symlink-safe path containment, and bounded file reads shared across
 * agents, evidence checking, and Design Review.
 */
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { basename, extname, resolve, sep } from "node:path";

/** Raster images: binary, nothing to read. */
export const RASTER_IMAGE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic)$/i;
/** Images, SVG included (text, but nobody reviews it as code). */
export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic|svg)$/i;
/** Binary files: nothing for a reviewer to read (raster images, fonts, archives, media). */
export const BINARY_FILE =
	/\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|heic|woff2?|ttf|otf|eot|pdf|zip|gz|mp4|mov|webm|mp3|wav)$/i;

/** A file's kind for a count: its extension (".txt"), or its name when it has none ("Makefile", ".gitignore"). */
export function extLabel(path: string): string {
	const name = basename(path);
	const ext = extname(name).toLowerCase();
	return ext || name;
}

/** Resolve a repo-relative path inside `root` (must already be realpath-resolved); refuses escapes incl. symlinks. */
export function contain(root: string, path: string): string {
	const abs = resolve(root, path.replace(/^\/+/, ""));
	const real = existsSync(abs) ? realpathSync(abs) : abs;
	if (real !== root && !real.startsWith(root + sep)) throw new Error(`path escapes the repository: ${path}`);
	return real;
}

/**
 * Read a regular UTF-8 file strictly inside `root` (symlink-safe) up to `maxBytes` (default 2 MB).
 * Returns `undefined` if missing, non-file, oversized, or escaping `root`.
 */
export async function readContainedFile(
	root: string,
	relPath: string,
	maxBytes = 2_000_000,
): Promise<string | undefined> {
	try {
		const realRoot = await fs.realpath(root);
		const p = contain(realRoot, relPath);
		const st = await fs.stat(p);
		if (!st.isFile() || st.size > maxBytes) return undefined;
		return await fs.readFile(p, "utf8");
	} catch {
		return undefined;
	}
}
