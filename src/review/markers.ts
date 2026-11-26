/**
 * Hidden HTML markers and text sanitization shared between rendering, the GitHub outbox, and reply handling.
 */
import { redactSecrets } from "../core/redact.ts";

export const SUMMARY_MARKER = "<!-- bb:summary -->";
export const DESCRIPTION_START = "<!-- bb:description:start -->";
export const DESCRIPTION_END = "<!-- bb:description:end -->";
export const runMarker = (runId: string) => `<!-- bb:run=${runId} -->`;
export const fpMarker = (fps: readonly string[]) => `<!-- bb:fp=${fps.join(",")} -->`;

/**
 * Fingerprints of a bot comment: only the trailing `<!-- bb:run=… --><!-- bb:fp=… -->` footer written by
 * `renderComment` counts. Model or source text quoted earlier in the body can contain a look-alike marker.
 */
export const parseFps = (body: string): string[] =>
	/<!-- bb:run=[\w.-]+ --><!-- bb:fp=([0-9a-f]{16}(?:,[0-9a-f]{16})*) -->\s*$/.exec(body)?.[1]?.split(",") ?? [];

/** Neutralize marker look-alikes in model/source-controlled text so only our footer parses as a marker. */
const unmark = (text: string) => text.replace(/<!--\s*bb:/g, "<!-- bb\u200b:");

/**
 * A ```suggestion fence in model prose would render as a one-click change that bypasses `suggestionApplies` (it
 * replaces whatever range the comment anchors). Only the suggestion block we add ourselves may be one; any other
 * becomes a plain code block.
 */
const unsuggest = (text: string) => text.replace(/^(\s*(?:`{3,}|~{3,}))\s*suggestion\b/gim, "$1diff");

/** Published text from models, quotes or tools: redact credentials and neutralize markers and suggestion fences. */
export const clean = (text: string) => unsuggest(unmark(redactSecrets(text)));

/**
 * Sanitize narrator text bound for the PR description (`pull.body`):
 *   - applies `clean()` (credential redaction + marker neutralization + suggestion-fence neutralization);
 *   - outside inline code spans: strips Markdown images (`![alt](url)` -> `alt`), inline/reference links,
 *     reference definitions, autolinks (`<https://...>`), raw HTML tags/comments; defangs bare HTTP(S) URLs;
 *     neutralizes `@mentions`; and backticks bare `#123` / `owner/repo#123` cross-references.
 */
export function sanitizeNarratorText(text: string): string {
	const base = clean(text);
	// a code span is one backtick, text, one backtick: a longer or unbalanced run isn't one in Markdown, so it's never
	// trusted as one here (its text gets the same treatment as the rest, and the stray backticks are dropped)
	const parts = base.split(/((?<!`)`[^`\n]+`(?!`))/g);
	return parts
		.map((part, i) => {
			if (i % 2 === 1) return part;
			let out = part.replace(/`/g, "'");
			// nested links (`[[a](x)](y)`) come apart one level at a time
			for (let prev = ""; prev !== out;) {
				prev = out;
				out = out.replace(/!\[([^\]]*)\]\([^)\n]*\)/g, "$1").replace(/\[([^\]]*)\]\([^)\n]*\)/g, "$1");
			}
			return out
				.replace(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S+.*$/gm, "")
				.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
				.replace(/<[a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*>/g, "")
				.replace(/<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>\n]*)?\/?>/g, "")
				.replace(/\b(https?):\/\//gi, "$1:/\u200b/")
				.replace(/@(?=[a-zA-Z0-9])/g, "@\u200b")
				.replace(/(^|[\s(])((?:[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)?#\d+)\b/g, "$1`$2`");
		})
		.join("");
}

function findAll(haystack: string, needle: string): number[] {
	const out: number[] = [];
	for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) out.push(i);
	return out;
}

function extractCompletePairs(body: string): { start: number; end: number }[] | null {
	const starts = findAll(body, DESCRIPTION_START);
	const ends = findAll(body, DESCRIPTION_END);
	if (starts.length === 0 || starts.length !== ends.length) return null;
	const pairs: { start: number; end: number }[] = [];
	for (let i = 0; i < starts.length; i++) {
		const start = starts[i];
		const endTag = ends[i];
		if (start === undefined || endTag === undefined || start >= endTag) return null;
		if (i > 0) {
			const prevEnd = pairs[i - 1]?.end ?? 0;
			if (start < prevEnd) return null;
		}
		pairs.push({ start, end: endTag + DESCRIPTION_END.length });
	}
	return pairs;
}

/**
 * Extract the bounded Bumblebee description block ONLY when there is strictly one `DESCRIPTION_START` preceding
 * strictly one `DESCRIPTION_END`. Duplicate or orphan markers return `null` so author text is never truncated.
 */
export function extractDescriptionBlock(body: string): { start: number; end: number; block: string } | null {
	const pairs = extractCompletePairs(body);
	if (!pairs || pairs.length !== 1) return null;
	const pair = pairs[0];
	return pair ? { start: pair.start, end: pair.end, block: body.slice(pair.start, pair.end) } : null;
}

/** Remove standalone or inline stray description marker lines without deleting surrounding author text. */
function stripStrayMarkers(text: string): string {
	return text
		.replace(/^[ \t]*(?:<!-- bb:description:(?:start|end) -->)[ \t]*\r?(?:\n|$)/gm, "")
		.replaceAll(DESCRIPTION_START, "")
		.replaceAll(DESCRIPTION_END, "");
}

/**
 * Remove Bumblebee's description block(s) from `body` while keeping author text byte-for-byte untouched.
 * Properly balanced `START < END < START < END` pairs are removed in full; truly unbalanced/orphan markers strip only
 * the marker tokens themselves (never text after an orphan START).
 */
export function stripDescriptionBlock(body: string): string {
	const pairs = extractCompletePairs(body);
	if (!pairs) return stripStrayMarkers(body);
	if (pairs.length === 1) {
		const ext = pairs[0];
		if (!ext) return body;
		const before = body.slice(0, ext.start);
		const after = body.slice(ext.end);
		if (before.trim() === "" && after.trim() === "") return "";
		if (before.trim() === "") return after.replace(/^(?:\r?\n)+/, "");
		if (after.trim() === "") return before.replace(/(?:\r?\n)+$/, "");
		const eol = before.includes("\r\n") ? "\r\n" : "\n";
		return `${before.replace(/(?:\r?\n)+$/, "")}${eol}${eol}${after.replace(/^(?:\r?\n)+/, "")}`;
	}
	const rawGaps: string[] = [];
	let cursor = 0;
	for (const p of pairs) {
		rawGaps.push(body.slice(cursor, p.start));
		cursor = p.end;
	}
	rawGaps.push(body.slice(cursor));
	const trimmed = rawGaps
		.map((gap, i) => {
			if (i === 0) return gap.replace(/(?:\r?\n)+$/, "");
			if (i === rawGaps.length - 1) return gap.replace(/^(?:\r?\n)+/, "");
			return gap.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
		})
		.filter((gap) => gap.trim() !== "");
	if (trimmed.length === 0) return "";
	const eol = body.includes("\r\n") ? "\r\n" : "\n";
	return trimmed.join(`${eol}${eol}`);
}

/**
 * Splice a pre-cleaned Bumblebee description block into `existingBody` without modifying any author-written text
 * outside the markers (no secret redaction or line-ending normalization is ever run on author text).
 * Passing an empty `block` strips any existing block (used when a repo opts out).
 */
export function spliceDescriptionBlock(existingBody: string, block: string): string {
	if (block.trim() === "") return stripDescriptionBlock(existingBody);
	const ext = extractDescriptionBlock(existingBody);
	if (ext) return `${existingBody.slice(0, ext.start)}${block}${existingBody.slice(ext.end)}`;
	const pairs = extractCompletePairs(existingBody);
	const cleaned = pairs ? stripDescriptionBlock(existingBody) : stripStrayMarkers(existingBody);
	if (cleaned.trim() === "") return block;
	const eol = cleaned.includes("\r\n") ? "\r\n" : "\n";
	return `${cleaned.replace(/(?:\r?\n)+$/, "")}${eol}${eol}${block}`;
}

/** True when `body` already holds a single valid description block tagged with `runMarker(runId)`. */
export function descriptionHasRun(body: string, runId: string): boolean {
	const ext = extractDescriptionBlock(body);
	return ext !== null && ext.block.includes(runMarker(runId));
}

function normalizeBlockForCompare(block: string): string {
	return block
		.replace(/\r\n?/g, "\n")
		.replace(/^<sub>head `[^`]+` · updated by Bumblebee<\/sub>\n?/gm, "")
		.replace(/<!-- bb:run=[\w.-]+ -->\n?/g, "")
		.trim();
}

/**
 * Compare the existing Bumblebee block in `existingBody` against `nextBlock` ignoring CRLF differences and the
 * volatile `head` / `bb:run` footer, so no-op re-runs don't emit unnecessary `pull_request.edited` webhooks.
 */
export function descriptionSemanticallyEqual(existingBody: string, nextBlock: string): boolean {
	const ext = extractDescriptionBlock(existingBody);
	if (!ext) return false;
	return normalizeBlockForCompare(ext.block) === normalizeBlockForCompare(nextBlock);
}
