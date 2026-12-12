/**
 * Pure Git unified-diff parser (shared by GitHub anchor mapping and GitHub-free local review context capture).
 */

export type Side = "LEFT" | "RIGHT";

export type Hunk = {
	readonly oldStart: number;
	readonly oldLines: number;
	readonly newStart: number;
	readonly newLines: number;
	/** New-file line numbers that are + or context in this hunk. */
	readonly right: ReadonlySet<number>;
	/** Old-file line numbers that are - or context in this hunk. */
	readonly left: ReadonlySet<number>;
	/** New-file line numbers added by this hunk. */
	readonly added: ReadonlySet<number>;
	/** Old-file line numbers deleted by this hunk. */
	readonly deleted: ReadonlySet<number>;
};

export type FileDiff = {
	readonly oldPath: string | null;
	readonly newPath: string | null;
	readonly status: "added" | "deleted" | "modified" | "renamed";
	readonly binary: boolean;
	readonly hunks: readonly Hunk[];
};

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Undo git's C-style path quoting (`"a\\tb\\303\\251"`): named escapes and octal bytes, decoded as UTF-8. */
function unquote(p: string): string {
	if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
	const bytes: number[] = [];
	const body = p.slice(1, -1);
	for (let i = 0; i < body.length; i++) {
		const cp = body.codePointAt(i);
		if (cp === undefined) break;
		const ch = String.fromCodePoint(cp);
		if (ch !== "\\") {
			bytes.push(...Buffer.from(ch, "utf8"));
			if (cp > 0xffff) i++;
			continue;
		}
		const next = body[i + 1] ?? "";
		const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
		if (oct) {
			bytes.push(Number.parseInt(oct[0], 8));
			i += 3;
		} else {
			bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
			i += 1;
		}
	}
	return Buffer.from(bytes).toString("utf8");
}

/** `---`/`+++` path: git appends a TAB after names containing spaces; keep every other byte (incl. trailing spaces). */
function stripPrefix(p: string): string | null {
	const u = unquote(p.endsWith("\t") ? p.slice(0, -1) : p);
	if (u === "/dev/null") return null;
	return u.replace(/^[ab]\//, "");
}

/** Paths from `diff --git a/X b/Y` when there are no ---/+++ lines (hunkless). Unquoted names may contain spaces. */
function headerPaths(header: string): [string, string] | undefined {
	const rest = header.slice("diff --git ".length);
	const q = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(rest);
	const q1 = q?.[1];
	const q2 = q?.[2];
	if (q1 && q2 && (q1.startsWith('"') || q2.startsWith('"'))) return [q1, q2];
	if ((rest.length - 1) % 2 === 0) {
		const half = (rest.length - 1) / 2;
		const a = rest.slice(0, half);
		const b = rest.slice(half + 1);
		if (rest[half] === " " && a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2)) return [a, b];
	}
	return q1 && q2 ? [q1, q2] : undefined;
}

/** Parse `git diff` output (default prefixes, rename detection on). */
export function parseUnifiedDiff(text: string): FileDiff[] {
	const files: FileDiff[] = [];
	const lines = text.split("\n");
	let i = 0;
	while (i < lines.length) {
		const header = lines[i];
		if (header === undefined || !header.startsWith("diff --git ")) {
			i++;
			continue;
		}
		let oldPath: string | null = null;
		let newPath: string | null = null;
		let renameFrom: string | null = null;
		let renameTo: string | null = null;
		let isNew = false;
		let isDeleted = false;
		let binary = false;
		const hunks: Hunk[] = [];
		i++;
		while (i < lines.length) {
			const l = lines[i];
			if (l === undefined || l.startsWith("diff --git ") || l.startsWith("@@")) break;
			if (l.startsWith("--- ")) oldPath = stripPrefix(l.slice(4));
			else if (l.startsWith("+++ ")) newPath = stripPrefix(l.slice(4));
			else if (l.startsWith("rename from ")) renameFrom = unquote(l.slice(12));
			else if (l.startsWith("rename to ")) renameTo = unquote(l.slice(10));
			else if (l.startsWith("new file mode")) isNew = true;
			else if (l.startsWith("deleted file mode")) isDeleted = true;
			else if (l.startsWith("Binary files ") || l === "GIT binary patch") binary = true;
			i++;
		}
		while (i < lines.length) {
			const hunkLine = lines[i];
			if (hunkLine === undefined || !hunkLine.startsWith("@@")) break;
			const m = HUNK_RE.exec(hunkLine);
			if (!m) break;
			const oldStart = Number(m[1]);
			const oldLines = m[2] === undefined ? 1 : Number(m[2]);
			const newStart = Number(m[3]);
			const newLines = m[4] === undefined ? 1 : Number(m[4]);
			const right = new Set<number>();
			const left = new Set<number>();
			const added = new Set<number>();
			const deleted = new Set<number>();
			let o = oldStart;
			let n = newStart;
			i++;
			while (i < lines.length) {
				const l = lines[i];
				if (l === undefined) break;
				if (l.startsWith("+")) {
					right.add(n);
					added.add(n);
					n++;
				} else if (l.startsWith("-")) {
					left.add(o);
					deleted.add(o);
					o++;
				} else if (l.startsWith(" ") || (l === "" && (o < oldStart + oldLines || n < newStart + newLines))) {
					right.add(n);
					left.add(o);
					o++;
					n++;
				} else if (l.startsWith("\\")) {
					// "\ No newline at end of file"
				} else break;
				i++;
			}
			hunks.push({ oldStart, oldLines, newStart, newLines, right, left, added, deleted });
		}
		if (oldPath === null && newPath === null) {
			const m = headerPaths(header);
			if (m) {
				oldPath = isNew ? null : stripPrefix(m[0]);
				newPath = isDeleted ? null : stripPrefix(m[1]);
			}
		}
		if (renameFrom !== null) oldPath = renameFrom;
		if (renameTo !== null) newPath = renameTo;
		let status: FileDiff["status"] = "modified";
		if (isNew) status = "added";
		else if (isDeleted) status = "deleted";
		else if (renameFrom !== null) status = "renamed";
		files.push({ oldPath, newPath, status, binary, hunks });
	}
	return files;
}
