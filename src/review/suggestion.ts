/**
 * A GitHub suggestion replaces the commented lines when the author clicks "Commit suggestion", so it is offered only
 * when it looks like real replacement code for exactly those lines. Anything else is shown as a plain code block.
 * Heuristics, tuned on run 2's four suggestions: prose ("Replace the `continue` with…"), a `(...)` placeholder, and a
 * bare fragment missing the line's trailing comma were all offered as one-click changes.
 */

export type SuggestionFit = { ok: true; text: string } | { ok: false; why: string };

const PROSE_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const COMMENT = /^\s*(\/\/|#|\/\*|\*|<!--|--)/;
const PLACEHOLDER = [
	// a line that is only an ellipsis, optionally after a comment marker
	/^\s*(?:(?:\/\/|#|\/\*|<!--|--)\s*)?(?:\.\.\.|…)\s*(?:\*\/|-->)?\s*$/m,
	// an ellipsis standing in for arguments or items: `(...)`, `[...]`, `{ ... }`, `x, ...;` (spread is `...name`)
	/(?:\.\.\.|…)\s*[)\]},;]/,
	// "... rest unchanged", "… existing code"
	/(?:\.\.\.|…)\s*(?:rest|existing|unchanged|same|other)\b/i,
];
const IMPERATIVE =
	/^\s*(?:Replace|Use|Add|Remove|Change|Move|Wrap|Call|Consider|Instead|Ensure|Make|Keep|Set|Delete|Pass|Return|Check)\s+[a-z`"']/;
const CODE_PUNCT = /[;{}()[\]=<>:]/;

const indentOf = (l: string) => /^\s*/.exec(l)?.[0] ?? "";
const lastNonEmpty = (ls: readonly string[]) => [...ls].reverse().find((l) => l.trim() !== "");

/**
 * Whether `suggestion` can be offered as the replacement for `rangeLines` lines of `path`. `original` is the current
 * text of those lines when known (it enables the fragment check and re-indenting).
 */
export function fitSuggestion(
	suggestion: string,
	opts: { path: string; rangeLines: number; original?: readonly string[] },
): SuggestionFit {
	const lines = suggestion.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
	if (suggestion.trim() === "") return { ok: true, text: "" }; // a deletion
	if (PLACEHOLDER.some((re) => re.test(suggestion))) return { ok: false, why: "placeholder" };
	if (!PROSE_FILE.test(opts.path)) {
		const code = lines.filter((l) => l.trim() !== "" && !COMMENT.test(l));
		if (code.some((l) => IMPERATIVE.test(l))) return { ok: false, why: "prose" };
		const wordy = code.some((l) => l.trim().split(/\s+/).length >= 5);
		if (code.length > 0 && wordy && !code.some((l) => CODE_PUNCT.test(l))) return { ok: false, why: "prose" };
	}
	const [n, r] = [lines.length, Math.max(1, opts.rangeLines)];
	if ((n > 3 * r || 3 * n < r) && Math.abs(n - r) > 4) return { ok: false, why: "line count" };
	const original = opts.original;
	if (!original?.length) return { ok: true, text: lines.join("\n") };
	// the range's last line ends a list item or statement: a replacement that drops it is a fragment
	// (a trailing line comment doesn't count; a statement may also end in a block's `}`)
	const endOf = (ls: readonly string[]) =>
		lastNonEmpty(ls)
			?.replace(/\s+(?:\/\/|#)\s.*$/, "")
			.trimEnd()
			.at(-1);
	const [end, sugEnd] = [endOf(original), endOf(lines)];
	const ends = end === "," ? [","] : end === ";" ? [";", "}"] : undefined;
	if (ends && !ends.includes(sugEnd ?? "")) return { ok: false, why: "fragment" };
	// a suggestion written flush left for an indented range. Comparing lines 2..n with the range's own tells the cases
	// apart: shifted left by the first line's indent as a whole (prefix every line), only the first line stripped
	// (prefix that line only), or anything else (not offered one-click: prefixing would mis-indent it)
	const nonEmpty = lines.filter((l) => l.trim() !== "");
	const minIndent = Math.min(...nonEmpty.map((l) => indentOf(l).length));
	const want = indentOf(original.find((l) => l.trim() !== "") ?? "");
	let text = lines.join("\n");
	if (minIndent === 0 && want) {
		const restMin = (ls: readonly string[]) => {
			const r = ls
				.filter((l) => l.trim() !== "")
				.slice(1)
				.map((l) => indentOf(l).length);
			return r.length ? Math.min(...r) : undefined;
		};
		const [sugRest, origRest] = [restMin(lines), restMin(original)];
		const all = () => lines.map((l) => (l.trim() === "" ? l : want + l)).join("\n");
		if (sugRest === undefined || sugRest === 0) text = all();
		else if (origRest !== undefined && sugRest === origRest - want.length) text = all();
		else if (origRest !== undefined && sugRest === origRest) {
			const first = lines.findIndex((l) => l.trim() !== "");
			text = lines.map((l, i) => (i === first ? want + l : l)).join("\n");
		} else if (origRest === undefined && sugRest < want.length) text = all();
		else return { ok: false, why: "indent" };
	}
	return { ok: true, text };
}

/** A fence longer than any backtick run in `text`, so the text can't close it. */
export function fenceFor(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
	return "`".repeat(Math.max(3, longest + 1));
}
