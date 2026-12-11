/**
 * Host-computed repository context (file tree + caller/dependency index) injected into headless review prompts
 * so `read_file`-only harnesses like `agy` never need shell search (`rg`/`fd`/`ls`), subagent escalation, or blind
 * path guessing.
 *
 * Combines:
 *   1. Bounded repository file tree from `listBlobs(mirror, headSha)` prioritized around changed files.
 *   2. Static `ImportGraph` repo-wide `importedBy` (with imported symbols & use line numbers) and `imports`
 *      for TS/JS/Python/Go files.
 *   3. Bounded host `rg` symbol-reference fallback (via `asTool`/`toolEnv`) for files without static graph callers
 *      (e.g. Swift, C++, Rust, Kotlin, Java, C#, Ruby, or dynamically referenced modules).
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import { matchesAny } from "../config/repo-config.ts";
import { pool } from "../core/async.ts";
import { BINARY_FILE } from "../core/files.ts";
import { showFile } from "../git/workspace.ts";
import { listBlobs } from "../index/blobs.ts";
import { type ImportGraph, isTestPath } from "../index/imports.ts";
import { asTool, toolEnv } from "../tooluser.ts";
import { sections } from "./diff-budget.ts";
import { importedNames, useLines } from "./interfaces.ts";

const run = promisify(execFile);

const NOISE_DIR_RE =
	/(^|\/)(node_modules|dist|build|vendor|\.next|\.nuxt|\.git|target|\.build|DerivedData|__pycache__|\.venv|venv|\.tox|\.mypy_cache|\.pytest_cache|Pods)\//;

export const DEFAULT_TREE_CHARS = 12_000;
export const DEFAULT_CALLERS_CHARS = 10_000;

const MAX_GRAPH_CALLERS_PER_FILE = 12;
const MAX_DETAILED_CALLERS_PER_FILE = 6;
const MAX_TOTAL_DETAIL_READS = 24;
const MAX_GRAPH_DEPS_PER_FILE = 12;
const MAX_RG_SYMBOLS_PER_FILE = 3;
const MAX_TOTAL_RG_QUERIES = 16;
const MAX_RG_FILES_PER_SYMBOL = 8;
const MAX_RG_LINES_PER_FILE = 3;

const GENERIC_STEMS = new Set([
	"index",
	"main",
	"utils",
	"util",
	"helper",
	"helpers",
	"types",
	"type",
	"config",
	"configs",
	"constants",
	"constant",
	"common",
	"shared",
	"models",
	"model",
	"views",
	"view",
	"styles",
	"style",
	"store",
	"state",
	"client",
	"server",
	"router",
	"routes",
	"errors",
	"error",
	"logger",
	"schema",
	"schemas",
	"mod",
	"lib",
	"init",
	"__init__",
	"test",
	"tests",
	"spec",
	"app",
	"base",
	"core",
	"api",
	"cli",
	"setup",
	"readme",
	"package",
	"makefile",
	"dockerfile",
]);

const GENERIC_SYMBOLS = new Set([
	"init",
	"setup",
	"start",
	"stop",
	"close",
	"reset",
	"clear",
	"clean",
	"build",
	"create",
	"update",
	"delete",
	"remove",
	"render",
	"handle",
	"parse",
	"format",
	"check",
	"verify",
	"validate",
	"fetch",
	"query",
	"write",
	"default",
	"error",
	"result",
	"value",
	"state",
	"props",
	"config",
	"options",
	"params",
	"context",
	"handler",
	"helper",
	"index",
	"items",
	"entry",
	"record",
]);

/**
 * Lightweight multi-language declaration matcher covering Swift, C/C++, Rust, Kotlin, Java, C#, Ruby, TS/JS, Python, Go.
 * Captures the declared type/function identifier in group 1 (alphanumeric + underscore, >= 5 chars).
 */
const DECL_SYMBOL_RE =
	/^\s*(?:(?:public|private|internal|fileprivate|protected|open|final|abstract|static|virtual|override|async|extern|export|default|pub(?:\([^)]*\))?)\s+)*(?:class|struct|enum|protocol|actor|trait|interface|typealias|typedef|func|fn|def|function\*?|module|object)\s+([A-Za-z_][A-Za-z0-9_]{4,})\b/;

const dirOf = (p: string): string => {
	const i = p.lastIndexOf("/");
	return i < 0 ? "" : p.slice(0, i);
};

const topPrefixOf = (p: string, depth = 2): string => {
	const segs = p.split("/");
	if (segs.length <= 1) return "";
	return segs.slice(0, Math.min(depth, segs.length - 1)).join("/");
};

const fileStemOf = (p: string): string => {
	const base = p.split("/").pop() ?? p;
	const dot = base.indexOf(".");
	return dot > 0 ? base.slice(0, dot) : base;
};

/** List tracked non-noise repository paths at `headSha`, excluding repo `exclude` globs. Fails open to `[]`. */
export async function listRepoPaths(mirror: string, headSha: string, exclude?: readonly string[]): Promise<string[]> {
	const blobs = await listBlobs(mirror, headSha).catch(() => []);
	const out: string[] = [];
	for (const b of blobs) {
		if (NOISE_DIR_RE.test(b.path)) continue;
		if (exclude?.length && matchesAny(b.path, exclude)) continue;
		out.push(b.path);
	}
	return out.sort();
}

/**
 * Format a deterministic, bounded flat repository file tree.
 * When all paths fit within `maxChars`, emits every path verbatim (one per line).
 * On large monorepos, prioritizes files in `focusPaths`' directories and sibling modules first, then summarizes
 * omitted directories by file count so reviewers never guess paths inside omitted directories.
 */
export function formatRepoTree(
	allPaths: readonly string[],
	focusPaths: readonly string[],
	maxChars = DEFAULT_TREE_CHARS,
): string {
	if (allPaths.length === 0 || maxChars <= 0) return "";
	const sorted = [...new Set(allPaths)].sort();
	const flat = sorted.join("\n");
	if (flat.length <= maxChars) return flat;

	const focusDirs = new Set(focusPaths.map(dirOf));
	const focusPrefixes = new Set(focusPaths.map((p) => topPrefixOf(p, 2)).filter(Boolean));
	const focusTop = new Set(focusPaths.map((p) => topPrefixOf(p, 1)).filter(Boolean));

	const tierOf = (p: string): number => {
		if (focusDirs.has(dirOf(p))) return 0;
		const p2 = topPrefixOf(p, 2);
		if (p2 && focusPrefixes.has(p2)) return 1;
		const p1 = topPrefixOf(p, 1);
		if (p1 && focusTop.has(p1)) return 2;
		return 3;
	};

	const prioritized = [...sorted].sort((a, b) => tierOf(a) - tierOf(b) || a.localeCompare(b));
	const reserveSummary = Math.min(1200, Math.floor(maxChars * 0.2));
	const listBudget = Math.max(200, maxChars - reserveSummary);

	const kept: string[] = [];
	const omitted: string[] = [];
	let used = 0;
	for (const p of prioritized) {
		const need = kept.length === 0 ? p.length : p.length + 1;
		if (used + need <= listBudget) {
			kept.push(p);
			used += need;
		} else {
			omitted.push(p);
		}
	}

	// Sort kept paths alphabetically for clean scanning
	kept.sort();
	const lines = [...kept];
	if (omitted.length > 0) {
		const counts = new Map<string, number>();
		for (const p of omitted) {
			const prefix = topPrefixOf(p, 2) || "(root)";
			counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
		}
		const summaryRows = [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([dir, n]) => `- ${dir === "(root)" ? "(root)" : `${dir}/`} (${n} file${n === 1 ? "" : "s"})`);
		const header = `\n# ${omitted.length} additional file(s) omitted for size (do not guess paths inside omitted dirs):`;
		let tail = header;
		let shownDirs = 0;
		for (const row of summaryRows) {
			if (used + tail.length + row.length + 1 > maxChars - 40) break;
			tail += `\n${row}`;
			shownDirs++;
		}
		if (shownDirs < summaryRows.length) {
			tail += `\n- … (+${summaryRows.length - shownDirs} more dirs)`;
		}
		lines.push(tail);
	}
	return lines.join("\n").slice(0, maxChars);
}

/** Extract high-signal lookup symbols for a file lacking static import-graph callers. */
export function extractLookupSymbols(path: string, fileText: string, fileDiffText = ""): string[] {
	const out: string[] = [];
	const add = (sym: string) => {
		const clean = sym.trim();
		if (clean.length < 5 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return;
		if (GENERIC_SYMBOLS.has(clean.toLowerCase())) return;
		if (!out.includes(clean)) out.push(clean);
	};

	// 1. Declarations touched on +/- diff lines first (highest signal)
	if (fileDiffText) {
		for (const raw of fileDiffText.split("\n")) {
			if (!/^[+-]/.test(raw) || /^(\+\+\+|---) /.test(raw)) continue;
			const m = DECL_SYMBOL_RE.exec(raw.slice(1));
			if (m?.[1]) add(m[1]);
			if (out.length >= MAX_RG_SYMBOLS_PER_FILE) return out;
		}
	}

	// 2. Specific file stem (e.g. `WsolaRenderer` from `WsolaRenderer.swift`)
	const stem = fileStemOf(path);
	if (stem.length >= 5 && !GENERIC_STEMS.has(stem.toLowerCase()) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem)) {
		add(stem);
		if (out.length >= MAX_RG_SYMBOLS_PER_FILE) return out;
	}

	// 3. Top-level declarations in the first 250 lines of the file
	if (fileText) {
		const lines = fileText.split("\n");
		const limit = Math.min(lines.length, 250);
		for (let i = 0; i < limit; i++) {
			const m = DECL_SYMBOL_RE.exec(lines[i] ?? "");
			if (m?.[1]) add(m[1]);
			if (out.length >= MAX_RG_SYMBOLS_PER_FILE) break;
		}
	}

	return out;
}

export type CallerIndexInput = {
	readonly focusPaths: readonly string[];
	readonly mirror: string;
	readonly headSha: string;
	readonly worktree: string;
	readonly graph?: ImportGraph;
	readonly diffText?: string;
	readonly exclude?: readonly string[];
	readonly skipped?: ReadonlySet<string>;
	readonly maxChars?: number;
};

/**
 * Build a bounded, deterministic repo-wide caller & dependency index for `focusPaths`.
 * Uses static `ImportGraph` edges first (with symbol names & use line numbers), and falls back to bounded host `rg`
 * fixed-string word matches for non-test files with no static `importedBy` edges (covering Swift/C++/Rust/etc.).
 */
export async function buildCallerIndex(opts: CallerIndexInput): Promise<string> {
	const maxChars = opts.maxChars ?? DEFAULT_CALLERS_CHARS;
	const skipped = opts.skipped ?? new Set<string>();
	const exclude = opts.exclude ?? [];
	const keepRef = (p: string): boolean =>
		!!p && !NOISE_DIR_RE.test(p) && !skipped.has(p) && !(exclude.length > 0 && matchesAny(p, exclude));

	const focus = [...new Set(opts.focusPaths)].filter((p) => !BINARY_FILE.test(p) && keepRef(p)).sort();
	if (focus.length === 0) return "";

	// Lazy cached blob reader from mirror@headSha
	const textCache = new Map<string, Promise<string>>();
	const readHead = (p: string): Promise<string> => {
		let cur = textCache.get(p);
		if (!cur) {
			cur = showFile(opts.mirror, opts.headSha, p)
				.then((t) => t ?? "")
				.catch(() => "");
			textCache.set(p, cur);
		}
		return cur;
	};

	// Index diff text by file path for symbol extraction
	const diffByFile = new Map<string, string>();
	if (opts.diffText) {
		for (const sec of sections(opts.diffText)) {
			diffByFile.set(sec.path, `${diffByFile.get(sec.path) ?? ""}\n${sec.text}`);
		}
	}

	const byProdFirst = (a: string, b: string) => Number(isTestPath(a)) - Number(isTestPath(b)) || a.localeCompare(b);

	// 1. Gather static import-graph callers & deps per focus file
	type FileEntry = {
		path: string;
		graphCallers: string[];
		graphDeps: string[];
		detailedCallers: string[];
		rgMatches: { symbol: string; refs: string[] }[];
	};

	const entries: FileEntry[] = [];
	const needsRgFallback: FileEntry[] = [];
	let detailReadsUsed = 0;

	for (const f of focus) {
		const rawCallers = opts.graph && Object.hasOwn(opts.graph.importedBy, f) ? (opts.graph.importedBy[f] ?? []) : [];
		const graphCallers = [...new Set(rawCallers)].filter((c) => c !== f && keepRef(c)).sort(byProdFirst);

		const rawDeps = opts.graph && Object.hasOwn(opts.graph.imports, f) ? (opts.graph.imports[f] ?? []) : [];
		const graphDeps = [...new Set(rawDeps)].filter((d) => d !== f && keepRef(d)).sort(byProdFirst);

		const detailedCallers: string[] = [];
		for (const caller of graphCallers.slice(0, MAX_GRAPH_CALLERS_PER_FILE)) {
			if (detailedCallers.length < MAX_DETAILED_CALLERS_PER_FILE && detailReadsUsed < MAX_TOTAL_DETAIL_READS) {
				detailReadsUsed++;
				const text = await readHead(caller);
				const names = text ? importedNames(caller, text, f) : [];
				if (names.length > 0) {
					const lineSet = new Set<number>();
					const symNames: string[] = [];
					for (const n of names.slice(0, 4)) {
						if (n.name !== "*" && n.name !== "default") symNames.push(n.name);
						for (const ln of useLines(text, n.local)) lineSet.add(ln);
					}
					const sortedLines = [...lineSet].sort((a, b) => a - b).slice(0, 4);
					const loc = sortedLines.length > 0 ? `${caller}:${sortedLines.join(",")}` : caller;
					const tag = symNames.length > 0 ? ` (${symNames.join(", ")})` : "";
					detailedCallers.push(`${loc}${tag}`);
					continue;
				}
			}
			detailedCallers.push(caller);
		}

		const entry: FileEntry = { path: f, graphCallers, graphDeps, detailedCallers, rgMatches: [] };
		entries.push(entry);
		if (graphCallers.length === 0 && !isTestPath(f)) {
			needsRgFallback.push(entry);
		}
	}

	// 2. Bounded host `rg` symbol lookup fallback for non-test files with no static import-graph callers
	if (needsRgFallback.length > 0) {
		const realWorktree = await fs.realpath(opts.worktree).catch(() => undefined);
		if (realWorktree) {
			type RgQuery = { entry: FileEntry; symbol: string };
			const queries: RgQuery[] = [];
			const seenSymPerFile = new Set<string>();
			for (const entry of needsRgFallback) {
				if (queries.length >= MAX_TOTAL_RG_QUERIES) break;
				const text = await readHead(entry.path);
				const syms = extractLookupSymbols(entry.path, text, diffByFile.get(entry.path) ?? "");
				for (const symbol of syms) {
					if (queries.length >= MAX_TOTAL_RG_QUERIES) break;
					const k = `${entry.path}\0${symbol}`;
					if (seenSymPerFile.has(k)) continue;
					seenSymPerFile.add(k);
					queries.push({ entry, symbol });
				}
			}

			// Deduplicate identical symbol searches across files in the same unit
			const symHits = new Map<string, Map<string, number[]>>();
			const uniqueSymbols = [...new Set(queries.map((q) => q.symbol))];
			await pool(uniqueSymbols, 4, async (symbol) => {
				try {
					const { stdout } = await run(
						...asTool("rg", ["--no-config", "-n", "-F", "-w", "--max-count", "4", "-e", symbol, "--", "."]),
						{
							cwd: realWorktree,
							maxBuffer: 2 << 20,
							timeout: 5_000,
							env: toolEnv(),
						},
					);
					const byFile = new Map<string, number[]>();
					for (const line of stdout.split("\n")) {
						if (!line) continue;
						const normalized = line.replace(/^\.\//, "");
						const firstColon = normalized.indexOf(":");
						if (firstColon <= 0) continue;
						const secondColon = normalized.indexOf(":", firstColon + 1);
						if (secondColon <= firstColon + 1) continue;
						const file = normalized.slice(0, firstColon);
						const lineNo = Number(normalized.slice(firstColon + 1, secondColon));
						if (!keepRef(file) || !Number.isInteger(lineNo) || lineNo < 1) continue;
						const list = byFile.get(file) ?? [];
						if (list.length < MAX_RG_LINES_PER_FILE && !list.includes(lineNo)) list.push(lineNo);
						byFile.set(file, list);
					}
					if (byFile.size > 0) symHits.set(symbol, byFile);
				} catch {
					/* no matches or rg unavailable: fail open */
				}
			});

			for (const q of queries) {
				const byFile = symHits.get(q.symbol);
				if (!byFile) continue;
				const files = [...byFile.keys()].filter((p) => p !== q.entry.path).sort(byProdFirst);
				if (files.length === 0) continue;
				const refs = files.slice(0, MAX_RG_FILES_PER_SYMBOL).map((file) => {
					const lns = (byFile.get(file) ?? []).sort((a, b) => a - b);
					return lns.length > 0 ? `${file}:${lns.join(",")}` : file;
				});
				if (files.length > MAX_RG_FILES_PER_SYMBOL) {
					refs.push(`+${files.length - MAX_RG_FILES_PER_SYMBOL} more`);
				}
				q.entry.rgMatches.push({ symbol: q.symbol, refs });
			}
		}
	}

	// 3. Render deterministically within `maxChars`
	const blocks: string[] = [];
	for (const e of entries) {
		const lines: string[] = [];
		if (e.detailedCallers.length > 0) {
			const extra =
				e.graphCallers.length > e.detailedCallers.length
					? `, +${e.graphCallers.length - e.detailedCallers.length} more`
					: "";
			lines.push(`  - imported by: ${e.detailedCallers.join(", ")}${extra}`);
		}
		if (e.graphDeps.length > 0) {
			const shownDeps = e.graphDeps.slice(0, MAX_GRAPH_DEPS_PER_FILE);
			const extra = e.graphDeps.length > shownDeps.length ? `, +${e.graphDeps.length - shownDeps.length} more` : "";
			lines.push(`  - imports: ${shownDeps.join(", ")}${extra}`);
		}
		for (const m of e.rgMatches) {
			lines.push(`  - referenced by (\`${m.symbol}\`): ${m.refs.join(", ")}`);
		}
		if (lines.length > 0) {
			blocks.push(`- ${e.path}\n${lines.join("\n")}`);
		}
	}

	if (blocks.length === 0) return "";
	const out: string[] = [];
	let used = 0;
	for (const b of blocks) {
		const need = out.length === 0 ? b.length : b.length + 1;
		if (used + need > maxChars - 32) {
			out.push("… (caller index truncated for size)");
			break;
		}
		out.push(b);
		used += need;
	}
	return out.join("\n");
}
