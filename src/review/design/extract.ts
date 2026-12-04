/**
 * Pure TypeScript symbol + notable literal extractor for Design Review.
 * Preserves Go `func`/`type` extraction and strict worktree realpath containment (`contain()`).
 */
import { promises as fs } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";

export type ExtractedSymbol = {
	readonly id: string;
	readonly symbol: string;
	readonly kind: "type" | "value";
	readonly file: string;
	readonly start: number;
	readonly end: number;
	readonly head: string;
};

export type ExtractedLiteral = {
	readonly literal: string;
	readonly from: string;
};

export type ExtractResult = {
	readonly symbols: ExtractedSymbol[];
	readonly literals: ExtractedLiteral[];
};

const EXTRACT_SUFFIXES = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".vue", ".svelte"]);
const TEST_FILE_RE = /\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|\/)(__tests__|tests?)\//;

const EXPORT_RE =
	/^export\s+(?:default\s+)?(?:async\s+)?(function\*?|const|let|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const PY_DEF_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;
const GO_TYPE_RE = /^type\s+([A-Z]\w*)\b/;
const GO_FUNC_RE = /^func\s+(?:\(([^)]*)\)\s*)?([A-Z]\w*)(?:\[[^\]]*\])?\s*\(/;
const TAILWIND_RE = /^[a-z0-9:\-[\]/.%!()]+(\s+[a-z0-9:\-[\]/.%!()]+)+$/;
const LITERAL_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.){12,}?)\1/g;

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

/**
 * Start line (1-based) → end line (1-based) for top-level definitions.
 * Ends each top-level symbol right before the next column-0 statement, trimming trailing blank lines.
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
		while (e > s && !(lines[e - 1] ?? "").trim()) e--;
		ends.set(s, e);
	}
	return ends;
}

async function resolveInside(realRepo: string, relPath: string): Promise<string | undefined> {
	try {
		const target = await fs.realpath(resolve(realRepo, relPath));
		const rel = relative(realRepo, target);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
		return target;
	} catch {
		return undefined;
	}
}

export async function extractSymbols(repo: string, paths: readonly string[]): Promise<ExtractResult> {
	const realRepo = await fs.realpath(repo);
	const files: string[] = [];
	const seen = new Set<string>();
	for (const p of paths) {
		const abs = await resolveInside(realRepo, p);
		if (!abs || seen.has(abs)) continue;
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
		if (TEST_FILE_RE.test(rel)) continue;
		const text = await fs.readFile(abs, "utf8").catch(() => "");
		if (!text) continue;
		const lines = text.split("\n");
		const ends = symbolEnds(lines);
		const suffix = extname(abs);

		for (let idx = 0; idx < lines.length; idx++) {
			const line = lines[idx] ?? "";
			const lineNo = idx + 1;
			let kind: string | undefined;
			let name: string | undefined;

			const em = EXPORT_RE.exec(line);
			if (em) {
				kind = em[1];
				name = em[2];
			} else if (suffix === ".py") {
				const pm = PY_DEF_RE.exec(line);
				if (pm) {
					kind = "def";
					name = pm[1];
				}
			} else if (suffix === ".go") {
				const gm = GO_TYPE_RE.exec(line);
				if (gm) {
					kind = "type";
					name = gm[1];
				} else {
					const fm = GO_FUNC_RE.exec(line);
					if (fm && fm[2]) {
						kind = "func";
						const stripped = (fm[1] ?? "").replace(/\[[^\]]*\]/g, "").trim();
						const rawRecv = stripped.split(/\s+/).at(-1) ?? "";
						const recv = rawRecv.replace(/\*/g, "");
						name = recv ? `${recv}.${fm[2]}` : fm[2];
					}
				}
			}

			if (kind && name) {
				const end = ends.get(lineNo) ?? lineNo;
				symbols.push({
					id: `${rel}:${name}`,
					symbol: name,
					kind: kind === "type" || kind === "interface" || kind === "enum" ? "type" : "value",
					file: rel,
					start: lineNo,
					end,
					head: lines.slice(idx, Math.min(end, lineNo + 14)).join("\n"),
				});
			}
		}

		LITERAL_RE.lastIndex = 0;
		for (const m of text.matchAll(LITERAL_RE)) {
			const lit = m[2];
			if (lit && keepLiteral(lit) && !literals.has(lit)) {
				literals.set(lit, rel);
			}
		}
	}

	return {
		symbols,
		literals: [...literals.entries()].slice(0, 80).map(([literal, from]) => ({ literal, from })),
	};
}
