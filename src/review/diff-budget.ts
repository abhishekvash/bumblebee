/**
 * Fit a unified diff into a character budget without silently cutting it: whole per-file sections are kept in order
 * (smallest first when it doesn't all fit, so more files are seen in full), and every file left out is listed with an
 * instruction to read it with the tools. Nothing disappears without the model being told.
 */
export type FittedDiff = { text: string; omitted: string[] };

/** Unquote a Git C-quoted path ("a/x\tb" with octal escapes), else return it as is. */
export function unquote(p: string): string {
	if (!p.startsWith('"') || !p.endsWith('"')) return p;
	const bytes: number[] = [];
	const body = p.slice(1, -1);
	const esc: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, "\\": 92 };
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (c === undefined) continue;
		if (c !== "\\") {
			bytes.push(...Buffer.from(c, "utf8"));
			continue;
		}
		const n = body[i + 1];
		if (n === undefined) {
			bytes.push(92);
			continue;
		}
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
	// Git ends a ---/+++ name that contains a space with a TAB
	const plus = /\n\+\+\+ (?:b\/)?(.+)\n/.exec(part)?.[1]?.replace(/\t$/, "");
	if (plus && plus !== "/dev/null") return unquote(plus.replace(/^"b\//, '"'));
	const minus = /\n--- (?:a\/)?(.+)\n/.exec(part)?.[1]?.replace(/\t$/, "");
	if (minus && minus !== "/dev/null") return unquote(minus.replace(/^"a\//, '"'));
	const head = /^diff --git (?:a\/(.+?)|"a\/(.+?)") (?:b\/(.+)|"b\/(.+)")$/m.exec(part);
	return head ? unquote(head[3] ?? `"${head[4]}"`) : "?";
}

/** Per-file sections; a header counts only at the start of the diff or right after a LF (Git's record separator). */
export function sections(diff: string): { path: string; text: string }[] {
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
/**
 * One prompt-sized part of a diff and the files it holds. `ranges`: per path, the new-file line ranges its hunks in
 * this part cover (from their `@@` headers), so a line can be matched to the part that shows it.
 */
export type DiffPart = { text: string; paths: string[]; ranges: Record<string, [number, number][]> };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** New-file line ranges of the hunks in `text`. */
export function newRanges(text: string): [number, number][] {
	const out: [number, number][] = [];
	for (const line of text.split("\n")) {
		const m = HUNK.exec(line);
		if (!m) continue;
		const start = Number(m[3]);
		const count = m[4] === undefined ? 1 : Number(m[4]);
		if (count > 0) out.push([start, start + count - 1]);
	}
	return out;
}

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
		// one hunk larger than a whole prompt: split its lines. Each part gets a correct header of its own (old and new
		// start lines and counts), so line numbers counted from it stay right
		flush();
		const [at, ...lines] = h.replace(/\n$/, "").split("\n");
		const m = at ? HUNK.exec(at) : null;
		if (!m) {
			out.push(header + h);
			continue;
		}
		const [oldStart, newStart, context] = [Number(m[1]), Number(m[3]), m[5] ?? ""];
		let oldSeen = 0;
		let newSeen = 0;
		let body: string[] = [];
		let size = 0;
		let first = true;
		const emit = () => {
			if (body.length === 0) return;
			let oldCount = 0;
			let newCount = 0;
			for (const l of body) {
				if (l.startsWith("\\")) continue; // "\ No newline at end of file"
				if (l.startsWith("-")) oldCount++;
				else if (l.startsWith("+")) newCount++;
				else {
					oldCount++;
					newCount++;
				}
			}
			const o = oldStart === 0 && oldCount === 0 && oldSeen === 0 ? 0 : oldStart + oldSeen;
			const n = newStart === 0 && newCount === 0 && newSeen === 0 ? 0 : newStart + newSeen;
			const head = `@@ -${o},${oldCount} +${n},${newCount} @@${first ? context : " (continued: the same hunk, later lines)"}`;
			out.push(`${header}${head}\n${body.join("\n")}\n`);
			oldSeen += oldCount;
			newSeen += newCount;
			body = [];
			size = 0;
			first = false;
		};
		for (const l of lines) {
			// never emit a part with no lines; a single line longer than a part stays whole (that part is over budget)
			if (body.length > 0 && size + l.length + 1 > room) emit();
			body.push(l);
			size += l.length + 1;
		}
		emit();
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
	const parts: DiffPart[] = [];
	let text = "";
	let paths: string[] = [];
	let ranges: Record<string, [number, number][]> = {};
	const flush = () => {
		if (text) parts.push({ text, paths: [...new Set(paths)], ranges });
		text = "";
		paths = [];
		ranges = {};
	};
	for (const sec of sections(diff))
		for (const piece of diff.length <= budget ? [sec.text] : pieces(sec, budget)) {
			if (text.length + piece.length > budget) flush();
			text += piece;
			paths.push(sec.path);
			ranges[sec.path] = [...(ranges[sec.path] ?? []), ...newRanges(piece)];
		}
	flush();
	if (parts.length === 0) parts.push({ text: diff, paths: [], ranges: {} });
	return parts;
}
