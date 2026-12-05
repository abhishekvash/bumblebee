/**
 * Pure TypeScript symbol, barrel re-export, notable literal, and exact added/deleted diff-range extractor
 * for v2 Holistic Design Review.
 *
 * Separates public contract surfaces (exports, re-export barrels, public methods of exported classes)
 * from changed private callables (no 10-line cutoff), and filters on exact +/- diff lines rather than
 * `-U3` hunk context ranges.
 */
import { promises as fs } from "node:fs";
import { extname, relative } from "node:path";
import { contain } from "../../core/files.ts";
import { isTestPath } from "../../index/imports.ts";
import { sections } from "../diff-budget.ts";

export type ExtractedSymbol = {
	readonly id: string;
	readonly symbol: string;
	readonly kind: "type" | "value";
	readonly visibility: "public" | "private";
	readonly callable: boolean;
	readonly declKind: "function" | "class" | "method" | "const" | "type" | "interface" | "enum" | "def" | "func";
	readonly file: string;
	readonly start: number;
	readonly end: number;
	readonly signature: string;
	readonly head: string;
};

export type ExtractedLiteral = {
	readonly literal: string;
	readonly from: string;
};

export type FileSymbols = {
	readonly path: string;
	readonly symbols: ExtractedSymbol[];
	readonly reexports: string[];
	readonly literals: ExtractedLiteral[];
};

export type ExtractResult = {
	readonly symbols: ExtractedSymbol[];
	readonly literals: ExtractedLiteral[];
};

export type ChangedLines = {
	readonly added: [number, number][];
	readonly deleted: [number, number][];
};

export type PublicSurfaceDelta = {
	readonly path: string;
	readonly added: ExtractedSymbol[];
	readonly removed: ExtractedSymbol[];
	readonly changed: { readonly base: ExtractedSymbol; readonly head: ExtractedSymbol }[];
	readonly reexportsAdded: string[];
	readonly reexportsRemoved: string[];
};

const EXTRACT_SUFFIXES = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".vue", ".svelte"]);

const EXPORT_RE =
	/^export\s+(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|const|let|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const PRIVATE_FN_RE = /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/;
const PRIVATE_ARROW_RE =
	/^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/;
const PRIVATE_FN_EXPR_RE = /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\*?\b/;
const CLASS_METHOD_RE =
	/^([ \t]+)(?:public\s+)?(?:static\s+)?(?:readonly\s+)?(?:async\s+)?(?!(?:if|for|while|switch|catch|return|throw|else|try|finally|private|protected|constructor|get|set|#)\b)([A-Za-z_$][\w$]*)\s*(?:<[^>{]*>)?\s*\(/;
const PY_TOP_RE = /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
const PY_METHOD_RE = /^[ \t]+(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/;
const GO_TYPE_RE = /^type\s+([A-Za-z_]\w*)\b/;
const GO_FUNC_RE = /^func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\(/;
const TAILWIND_RE = /^[a-z0-9:\-[\]/.%!()]+(\s+[a-z0-9:\-[\]/.%!()]+)+$/;
const LITERAL_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.){12,}?)\1/g;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function keepLiteral(s: string): boolean {
	if (
		s.includes("${") ||
		s.startsWith("#/") ||
		s.startsWith("./") ||
		s.startsWith("../") ||
		s.startsWith("http") ||
		s.startsWith("/") ||
		s.startsWith("@") ||
		s.startsWith("M") ||
		/[={}<>]/.test(s)
	) {
		return false;
	}
	if (s.startsWith("(") && s.includes(":")) return true; // media query
	if (s.includes(" ") && /[A-Z]/.test(s) && s.length >= 16 && !TAILWIND_RE.test(s)) return true; // user message
	if (!s.includes(" ") && /[:_.]/.test(s) && /[A-Za-z]{4}/.test(s) && !/[()[\]/%]/.test(s)) return true; // namespaced key
	return false;
}

/** Coalesce sorted 1-based line numbers into inclusive `[start, end]` intervals. */
function coalesceLines(nums: readonly number[]): [number, number][] {
	if (nums.length === 0) return [];
	const out: [number, number][] = [];
	let start = nums[0] ?? 0;
	let prev = start;
	for (let i = 1; i < nums.length; i++) {
		const n = nums[i] ?? 0;
		if (n === prev || n === prev + 1) {
			prev = n;
		} else {
			out.push([start, prev]);
			start = n;
			prev = n;
		}
	}
	out.push([start, prev]);
	return out;
}

/**
 * Extract exact added (new-file) and deleted (old-file) line intervals per file from a unified diff,
 * excluding unchanged `-U3` context lines.
 */
export function changedLineRanges(diffText: string): Map<string, ChangedLines> {
	const out = new Map<string, ChangedLines>();
	for (const sec of sections(diffText)) {
		const added: number[] = [];
		const deleted: number[] = [];
		let oldLine = 0;
		let newLine = 0;
		let inHunk = false;
		for (const line of sec.text.split("\n")) {
			const hm = HUNK_HEADER_RE.exec(line);
			if (hm) {
				oldLine = Number(hm[1]);
				newLine = Number(hm[3]);
				inHunk = true;
				continue;
			}
			if (!inHunk) continue;
			if (line.startsWith("+")) {
				added.push(newLine);
				newLine++;
			} else if (line.startsWith("-")) {
				deleted.push(oldLine);
				oldLine++;
			} else if (line.startsWith(" ")) {
				oldLine++;
				newLine++;
			} else if (line.startsWith("\\")) {
				// "\ No newline at end of file" — does not advance line counters
			} else {
				inHunk = false;
			}
		}
		const prev = out.get(sec.path);
		if (prev) {
			const mergedAdd = [...prev.added, ...coalesceLines(added)].sort((a, b) => a[0] - b[0]);
			const mergedDel = [...prev.deleted, ...coalesceLines(deleted)].sort((a, b) => a[0] - b[0]);
			out.set(sec.path, { added: mergedAdd, deleted: mergedDel });
		} else {
			out.set(sec.path, { added: coalesceLines(added), deleted: coalesceLines(deleted) });
		}
	}
	return out;
}

/** Whether inclusive line range `[start, end]` overlaps any interval in `ranges`. */
export function overlapsAny(start: number, end: number, ranges: readonly [number, number][]): boolean {
	for (const [lo, hi] of ranges) {
		if (start <= hi && lo <= end) return true;
	}
	return false;
}

/**
 * Start line (1-based) → end line (1-based) for top-level definitions.
 * Ends each top-level symbol right before the next column-0 statement, trimming trailing blank/comment lines.
 */
function symbolEnds(lines: readonly string[]): Map<number, number> {
	const starts: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i] ?? "";
		if (
			l.length > 0 &&
			!/^\s/.test(l) &&
			!l.startsWith("}") &&
			!l.startsWith(")") &&
			!l.startsWith("]") &&
			!l.startsWith("*/")
		) {
			starts.push(i + 1);
		}
	}
	const ends = new Map<number, number>();
	for (let k = 0; k < starts.length; k++) {
		const s = starts[k];
		if (s === undefined) continue;
		const next = starts[k + 1];
		let e = next !== undefined ? next - 1 : lines.length;
		while (e > s) {
			const tail = (lines[e - 1] ?? "").trim();
			if (tail && !tail.startsWith("//") && !tail.startsWith("/*") && !tail.startsWith("*") && !tail.startsWith("#")) {
				break;
			}
			e--;
		}
		ends.set(s, e);
	}
	return ends;
}

/** Compact 1-line signature header (collapsing multi-line parameter lists up to 160 chars). */
function signatureOf(lines: readonly string[], startIdx: number, endLine: number): string {
	const parts: string[] = [];
	for (let i = startIdx; i < Math.min(endLine, startIdx + 6); i++) {
		const t = (lines[i] ?? "").trim();
		if (!t) continue;
		parts.push(t);
		if (t.includes("{") || t.includes("=>") || t.endsWith(";") || t.endsWith(":")) break;
	}
	return parts
		.join(" ")
		.replace(/\s*\{\s*$/, "")
		.replace(/\s+/g, " ")
		.slice(0, 160);
}

/** Whether an exported JS/TS `const`/`let` initializer looks callable (`=>` or `function`). */
function isCallableConst(lines: readonly string[], startIdx: number, endLine: number): boolean {
	const head = lines.slice(startIdx, Math.min(endLine, startIdx + 5)).join(" ");
	return /=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>|=\s*(?:async\s+)?function\*?\b/.test(
		head,
	);
}

/** Pure in-memory symbol, barrel re-export, and notable literal extraction for one source file. */
export function symbolsOf(rel: string, text: string): FileSymbols {
	const suffix = extname(rel);
	if (!EXTRACT_SUFFIXES.has(suffix) || !text) {
		return { path: rel, symbols: [], reexports: [], literals: [] };
	}
	const lines = text.split("\n");
	const ends = symbolEnds(lines);
	const symbols: ExtractedSymbol[] = [];
	const reexports: string[] = [];
	const literals = new Map<string, string>();
	const isTsJs = /\.(ts|tsx|js|jsx|mjs|vue|svelte)$/.test(suffix);

	// Capture barrel re-exports (single or multi-line `export ... from "..."`)
	if (isTsJs) {
		const reexportRe =
			/^export\s+(type\s+)?(\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]{0,1200}?\})\s+from\s+['"]([^'"]+)['"]/gm;
		for (const m of text.matchAll(reexportRe)) {
			const isType = m[1] ? "type " : "";
			const clause = (m[2] ?? "").replace(/\s+/g, " ").trim();
			const from = m[3] ?? "";
			reexports.push(`export ${isType}${clause} from "${from}"`.slice(0, 160));
		}
	}

	let activeClass: { name: string; end: number; isPy: boolean; public: boolean } | undefined;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx] ?? "";
		const lineNo = idx + 1;
		if (activeClass && lineNo > activeClass.end) activeClass = undefined;

		if (isTsJs) {
			const em = EXPORT_RE.exec(line);
			if (em?.[1] && em[2]) {
				const rawKind = em[1].replace(/\*$/, "");
				const name = em[2];
				const end = ends.get(lineNo) ?? lineNo;
				const isType = rawKind === "type" || rawKind === "interface" || rawKind === "enum";
				const declKind = (rawKind === "let" ? "const" : rawKind) as ExtractedSymbol["declKind"];
				const callable = declKind === "function" || (declKind === "const" && isCallableConst(lines, idx, end));
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: isType ? "type" : "value",
					visibility: "public",
					callable,
					declKind,
					file: rel,
					start: lineNo,
					end,
					signature: signatureOf(lines, idx, end),
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
				if (declKind === "class") activeClass = { name, end, isPy: false, public: true };
				continue;
			}
			// Private top-level callables (no 10-line cutoff!)
			const pf = PRIVATE_FN_RE.exec(line) ?? PRIVATE_ARROW_RE.exec(line) ?? PRIVATE_FN_EXPR_RE.exec(line);
			if (pf?.[1]) {
				const name = pf[1];
				const end = ends.get(lineNo) ?? lineNo;
				const declKind = PRIVATE_FN_RE.test(line) ? "function" : "const";
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: "value",
					visibility: "private",
					callable: true,
					declKind,
					file: rel,
					start: lineNo,
					end,
					signature: signatureOf(lines, idx, end),
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
				continue;
			}
			// Public methods of exported classes (when class body > 20 lines)
			if (activeClass && !activeClass.isPy && activeClass.public && activeClass.end - lineNo >= 0) {
				const mm = CLASS_METHOD_RE.exec(line);
				const indent = mm?.[1] ?? "";
				const methodName = mm?.[2];
				// Restrict to single-level class body indentation (1 tab or 2-4 spaces) to avoid nested callbacks
				if (methodName && (indent === "\t" || indent === "  " || indent === "    ")) {
					const name = `${activeClass.name}.${methodName}`;
					// Approximate method end at next sibling member or class end
					let mEnd = activeClass.end;
					for (let j = idx + 1; j < activeClass.end; j++) {
						const l = lines[j] ?? "";
						if (l.startsWith(indent) && l[indent.length] === "}") {
							mEnd = j + 1;
							break;
						}
					}
					symbols.push({
						id: `${rel}:${name}`,
						symbol: name,
						kind: "value",
						visibility: "public",
						callable: true,
						declKind: "method",
						file: rel,
						start: lineNo,
						end: mEnd,
						signature: signatureOf(lines, idx, mEnd),
						head: lines.slice(idx, Math.min(mEnd, lineNo + 10)).join("\n"),
					});
				}
			}
		} else if (suffix === ".py") {
			const pm = PY_TOP_RE.exec(line);
			if (pm?.[1] && pm[2]) {
				const rawKind = pm[1] as "def" | "class";
				const name = pm[2];
				const end = ends.get(lineNo) ?? lineNo;
				const pub = !name.startsWith("_");
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: "value",
					visibility: pub ? "public" : "private",
					callable: rawKind === "def",
					declKind: rawKind,
					file: rel,
					start: lineNo,
					end,
					signature: signatureOf(lines, idx, end),
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
				if (rawKind === "class") activeClass = { name, end, isPy: true, public: pub };
				continue;
			}
			if (activeClass?.isPy && activeClass.public) {
				const mm = PY_METHOD_RE.exec(line);
				if (mm?.[1] && !mm[1].startsWith("_")) {
					const name = `${activeClass.name}.${mm[1]}`;
					symbols.push({
						id: `${rel}:${name}`,
						symbol: name,
						kind: "value",
						visibility: "public",
						callable: true,
						declKind: "method",
						file: rel,
						start: lineNo,
						end: Math.min(activeClass.end, lineNo + 20),
						signature: signatureOf(lines, idx, activeClass.end),
						head: lines.slice(idx, Math.min(activeClass.end, lineNo + 10)).join("\n"),
					});
				}
			}
		} else if (suffix === ".go") {
			const gm = GO_TYPE_RE.exec(line);
			if (gm?.[1]) {
				const name = gm[1];
				const end = ends.get(lineNo) ?? lineNo;
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: "type",
					visibility: /^[A-Z]/.test(name) ? "public" : "private",
					callable: false,
					declKind: "type",
					file: rel,
					start: lineNo,
					end,
					signature: signatureOf(lines, idx, end),
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
				continue;
			}
			const fm = GO_FUNC_RE.exec(line);
			if (fm?.[2]) {
				const fnName = fm[2];
				const stripped = (fm[1] ?? "").replace(/\[[^\]]*\]/g, "").trim();
				const rawRecv = stripped.split(/\s+/).at(-1) ?? "";
				const recv = rawRecv.replace(/\*/g, "");
				const name = recv ? `${recv}.${fnName}` : fnName;
				const end = ends.get(lineNo) ?? lineNo;
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: "value",
					visibility: /^[A-Z]/.test(fnName) ? "public" : "private",
					callable: true,
					declKind: "func",
					file: rel,
					start: lineNo,
					end,
					signature: signatureOf(lines, idx, end),
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
			}
		}
	}

	LITERAL_RE.lastIndex = 0;
	for (const m of text.matchAll(LITERAL_RE)) {
		const lit = m[2];
		if (lit && keepLiteral(lit) && !literals.has(lit)) {
			literals.set(lit, rel);
		}
	}

	return {
		path: rel,
		symbols,
		reexports,
		literals: [...literals.entries()].map(([literal, from]) => ({ literal, from })),
	};
}

/**
 * Diff public contract surface between `base` and `head` of one file, filtered by exact changed lines
 * so unchanged neighboring symbols in `-U3` context are never reported as modified.
 */
export function diffPublicSurface(
	path: string,
	base: FileSymbols | undefined,
	head: FileSymbols | undefined,
	ranges?: ChangedLines,
): PublicSurfaceDelta {
	const basePub = new Map<string, ExtractedSymbol>();
	for (const s of base?.symbols ?? []) if (s.visibility === "public") basePub.set(s.symbol, s);
	const headPub = new Map<string, ExtractedSymbol>();
	for (const s of head?.symbols ?? []) if (s.visibility === "public") headPub.set(s.symbol, s);

	const added: ExtractedSymbol[] = [];
	const removed: ExtractedSymbol[] = [];
	const changed: { base: ExtractedSymbol; head: ExtractedSymbol }[] = [];

	for (const [name, hs] of headPub.entries()) {
		const bs = basePub.get(name);
		if (!bs) {
			added.push(hs);
		} else if (bs.signature !== hs.signature) {
			if (!ranges || overlapsAny(hs.start, hs.end, ranges.added) || overlapsAny(bs.start, bs.end, ranges.deleted)) {
				changed.push({ base: bs, head: hs });
			}
		}
	}
	for (const [name, bs] of basePub.entries()) {
		if (!headPub.has(name)) removed.push(bs);
	}

	const baseRe = new Set(base?.reexports ?? []);
	const headRe = new Set(head?.reexports ?? []);
	const reexportsAdded = [...headRe].filter((r) => !baseRe.has(r));
	const reexportsRemoved = [...baseRe].filter((r) => !headRe.has(r));

	return { path, added, removed, changed, reexportsAdded, reexportsRemoved };
}

/** Extract public symbols & notable literals across `paths` in a checked-out worktree. */
export async function extractSymbols(repo: string, paths: readonly string[]): Promise<ExtractResult> {
	const realRepo = await fs.realpath(repo);
	const files: string[] = [];
	const seen = new Set<string>();
	for (const p of paths) {
		let abs: string;
		try {
			abs = contain(realRepo, p);
		} catch {
			continue;
		}
		if (seen.has(abs)) continue;
		const st = await fs.stat(abs).catch(() => undefined);
		if (!st?.isFile()) continue;
		if (!EXTRACT_SUFFIXES.has(extname(abs))) continue;
		seen.add(abs);
		files.push(abs);
	}
	files.sort();

	const symbols: ExtractedSymbol[] = [];
	const literals = new Map<string, string>();
	for (const abs of files) {
		const rel = relative(realRepo, abs).replace(/\\/g, "/");
		if (isTestPath(rel)) continue;
		const text = await fs.readFile(abs, "utf8").catch(() => "");
		if (!text) continue;
		const parsed = symbolsOf(rel, text);
		for (const sym of parsed.symbols) if (sym.visibility === "public") symbols.push(sym);
		for (const lit of parsed.literals) if (!literals.has(lit.literal)) literals.set(lit.literal, lit.from);
	}

	return {
		symbols,
		literals: [...literals.entries()].slice(0, 80).map(([literal, from]) => ({ literal, from })),
	};
}
