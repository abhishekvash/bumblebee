/**
 * Unified diff → anchor map for GitHub review comments.
 *
 * GitHub accepts a review comment on a line that is in a hunk of the PR diff:
 *   RIGHT side: added (+) or context ( ) lines, numbered in the new file;
 *   LEFT side: deleted (-) or context lines, numbered in the old file.
 * A multi-line comment needs start and end on the same side and within the same hunk.
 */
import { type FileDiff, type Hunk, parseUnifiedDiff, type Side } from "../git/diff.ts";

export { type FileDiff, type Hunk, parseUnifiedDiff, type Side };

export type Anchor =
	| { readonly kind: "line"; readonly path: string; readonly side: Side; readonly line: number }
	| {
			readonly kind: "range";
			readonly path: string;
			readonly side: Side;
			readonly startLine: number;
			readonly line: number;
	  };

export class AnchorMap {
	readonly #byNewPath = new Map<string, FileDiff>();
	readonly #byOldPath = new Map<string, FileDiff>();

	readonly files: readonly FileDiff[];

	constructor(files: readonly FileDiff[]) {
		this.files = files;
		for (const f of files) {
			if (f.newPath !== null) this.#byNewPath.set(f.newPath, f);
			if (f.oldPath !== null) this.#byOldPath.set(f.oldPath, f);
		}
	}

	static fromDiff(text: string): AnchorMap {
		return new AnchorMap(parseUnifiedDiff(text));
	}

	file(path: string): FileDiff | undefined {
		return this.#byNewPath.get(path) ?? this.#byOldPath.get(path);
	}

	changedPaths(): string[] {
		return this.files.map((f) => f.newPath ?? f.oldPath).filter((p): p is string => Boolean(p));
	}

	/**
	 * Resolve a finding's location to a commentable anchor, or `undefined` (→ summary).
	 * `side` defaults to RIGHT. A range that crosses hunks is clamped to its end line's hunk; if `startLine`
	 * falls outside that hunk, it degrades to a single-line anchor at `line`.
	 */
	anchor(path: string, startLine: number, endLine: number, side: Side = "RIGHT"): Anchor | undefined {
		const f = side === "RIGHT" ? this.#byNewPath.get(path) : (this.#byOldPath.get(path) ?? this.#byNewPath.get(path));
		if (f === undefined || f.binary) return undefined;
		// GitHub identifies a PR file by its new path, on either side; only a deletion has just the old one
		if (side === "RIGHT" && f.newPath === null) return undefined;
		const p = f.newPath ?? f.oldPath;
		if (p === null) return undefined;
		const set = (h: Hunk) => (side === "RIGHT" ? h.right : h.left);
		const lo = Math.min(startLine, endLine);
		const hi = Math.max(startLine, endLine);
		const hunk = f.hunks.find((h) => set(h).has(hi)) ?? f.hunks.find((h) => set(h).has(lo));
		if (hunk === undefined) return undefined;
		const lines = set(hunk);
		const end = lines.has(hi) ? hi : lo;
		const start = lines.has(lo) && lo < end ? lo : undefined;
		return start === undefined
			? { kind: "line", path: p, side, line: end }
			: { kind: "range", path: p, side, startLine: start, line: end };
	}
}

/** Octokit `pulls.createReview` comment fields for an anchor. */
export function toReviewComment(a: Anchor, body: string) {
	return a.kind === "line"
		? { path: a.path, side: a.side, line: a.line, body }
		: { path: a.path, side: a.side, start_side: a.side, start_line: a.startLine, line: a.line, body };
}
