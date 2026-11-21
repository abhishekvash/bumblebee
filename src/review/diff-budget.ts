/**
 * Fit a unified diff into a character budget without silently cutting it: whole per-file sections are kept in order
 * (smallest first when it doesn't all fit, so more files are seen in full), and every file left out is listed with an
 * instruction to read it with the tools. Nothing disappears without the model being told.
 */
export type FittedDiff = { text: string; omitted: string[] };

/** Unquote a Git C-quoted path ("a/x\tb" with octal escapes), else return it as is. */
function unquote(p: string): string {
	if (!p.startsWith('"') || !p.endsWith('"')) return p;
	const bytes: number[] = [];
	const body = p.slice(1, -1);
	const esc: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, "\\": 92 };
	for (let i = 0; i < body.length; i++) {
		const c = body[i]!;
		if (c !== "\\") {
			bytes.push(...Buffer.from(c, "utf8"));
			continue;
		}
		const n = body[i + 1]!;
		if (/[0-7]/.test(n)) {
			bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
			i += 3;
		} else {
			bytes.push(esc[n] ?? n.charCodeAt(0));
			i += 1;
		}
	}
	return Buffer.from(bytes).toString("utf8");
}

/** The new path of a section, from its `+++` line (or `---` for deletions), else its header. */
function pathOf(part: string): string {
	const plus = /\n\+\+\+ (?:b\/)?(.+)\n/.exec(part)?.[1];
	if (plus && plus !== "/dev/null") return unquote(plus.replace(/^"b\//, '"'));
	const minus = /\n--- (?:a\/)?(.+)\n/.exec(part)?.[1];
	if (minus && minus !== "/dev/null") return unquote(minus.replace(/^"a\//, '"'));
	const head = /^diff --git (?:a\/(.+?)|"a\/(.+?)") (?:b\/(.+)|"b\/(.+)")$/m.exec(part);
	return head ? unquote(head[3] ?? `"${head[4]}"`) : "?";
}

/** Per-file sections; a header counts only at the start of the diff or right after a LF (Git's record separator). */
function sections(diff: string): { path: string; text: string }[] {
	const out: { path: string; text: string }[] = [];
	const starts: number[] = [];
	if (diff.startsWith("diff --git ")) starts.push(0);
	for (let i = diff.indexOf("\ndiff --git "); i >= 0; i = diff.indexOf("\ndiff --git ", i + 1)) starts.push(i + 1);
	if (starts[0] !== 0 && diff.length) starts.unshift(0);
	for (const [k, s] of starts.entries()) {
		const part = diff.slice(s, starts[k + 1] ?? diff.length);
		if (part.trim()) out.push({ path: pathOf(part), text: part });
	}
	return out;
}

/** At most this share of the budget lists omitted files; the rest of the list is counted, not named. */
const NOTICE_SHARE = 0.05;

export function fitDiff(diff: string, budget: number): FittedDiff {
	if (diff.length <= budget) return { text: diff, omitted: [] };
	const secs = sections(diff);
	// selection by section, not by path: two sections can share a path key
	const keep = new Set<number>();
	let used = 0;
	const order = secs.map((s, i) => ({ s, i })).sort((a, b) => a.s.text.length - b.s.text.length);
	for (const { s, i } of order) {
		if (used + s.text.length > budget * (1 - NOTICE_SHARE)) continue;
		keep.add(i);
		used += s.text.length;
	}
	const omitted = secs.filter((_, i) => !keep.has(i)).map((s) => s.path);
	const text = secs
		.filter((_, i) => keep.has(i))
		.map((s) => s.text)
		.join("");
	// the notice stays within the reserved share; file names are listed one per line (data, not prose)
	const room = Math.max(500, Math.floor(budget * NOTICE_SHARE) - 400);
	const listed: string[] = [];
	let size = 0;
	for (const p of omitted) {
		if (size + p.length + 1 > room) break;
		listed.push(p);
		size += p.length + 1;
	}
	const more = omitted.length - listed.length;
	return {
		text: `${text}\n[${omitted.length} changed file(s) are not shown here because the diff is too large. They are part of this review: read them with read_file (and git context via grep) before concluding. A deleted file can't be read at the head, so judge its removal from its callers. Files:\n${listed.join("\n")}${more > 0 ? `\n… and ${more} more (list_files and grep find them)` : ""}\n]`,
		omitted,
	};
}

/** One prompt-sized part of a diff and the files it holds. */
export type DiffPart = { text: string; paths: string[] };

/** A file section split at hunk boundaries (a hunk too big alone at line boundaries), each piece with the header. */
function pieces(sec: { path: string; text: string }, budget: number): string[] {
	if (sec.text.length <= budget) return [sec.text];
	const firstHunk = sec.text.search(/^@@ /m);
	if (firstHunk < 0) return [sec.text]; // a binary or mode-only section can't be split; it is small in practice
	const header = sec.text.slice(0, firstHunk);
	const room = Math.max(1000, budget - header.length - 200);
	const hunks = sec.text
		.slice(firstHunk)
		.split(/\n(?=@@ )/)
		.map((h) => (h.endsWith("\n") ? h : `${h}\n`));
	const out: string[] = [];
	let cur = "";
	const flush = () => {
		if (cur) out.push(header + cur);
		cur = "";
	};
	for (const h of hunks) {
		if (h.length <= room) {
			if (cur.length + h.length > room) flush();
			cur += h;
			continue;
		}
		// one hunk larger than a whole prompt: split its lines; each continuation names the hunk it belongs to
		flush();
		const [at, ...lines] = h.replace(/\n$/, "").split("\n");
		let part = `${at}\n`;
		for (const l of lines) {
			if (part.length + l.length + 1 > room) {
				out.push(header + part);
				part = `${at} (continued: the same hunk, later lines)\n`;
			}
			part += `${l}\n`;
		}
		out.push(header + part);
	}
	flush();
	return out;
}

/**
 * Split a diff into parts that each fit `budget`, losing nothing: whole file sections are packed in order, a file too
 * big for one part is split at hunks (a huge hunk at lines), and every part repeats its file headers. One reviewer
 * conversation per part means every changed line is read, instead of being cut or left to "read it with the tools".
 */
export function splitDiff(diff: string, budget: number): DiffPart[] {
	if (diff.length <= budget) return [{ text: diff, paths: sections(diff).map((s) => s.path) }];
	const parts: DiffPart[] = [];
	let text = "";
	let paths: string[] = [];
	const flush = () => {
		if (text) parts.push({ text, paths: [...new Set(paths)] });
		text = "";
		paths = [];
	};
	for (const sec of sections(diff))
		for (const piece of pieces(sec, budget)) {
			if (text.length + piece.length > budget) flush();
			text += piece;
			paths.push(sec.path);
		}
	flush();
	return parts;
}
