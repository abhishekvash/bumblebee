/**
 * Static import graph of a revision (no LLM), plus on-disk per-SHA caching and base→head structural diffing.
 *
 * Built from static import statements (TS/JS `import`/`require`/`export from` with tsconfig `paths` aliases and
 * value vs `import type` distinction, Python `import`/`from … import` with `if TYPE_CHECKING:` blocks, Go `import`
 * of in-module packages). Used by the review plan for grouping concerns, Stage-1 interface slices, and the v2
 * holistic Design Review Architectural Dossier.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isRecord } from "../core/errors.ts";
import { git } from "../git/workspace.ts";
import { listBlobs, readBlobs } from "./blobs.ts";

export const GRAPH_VERSION = 2;

const TS_FROM_IMPORT = /\b(import|export)\s+([^'";]{0,4000}?)\s+from\s*['"]([^'"\n]+)['"]/g;
const TS_SIDE_OR_DYN_IMPORT = /\b(?:import\s*\(\s*|import\s+|require\s*\(\s*)['"]([^'"\n]+)['"]/g;
const PY_IMPORT_LINE = /^[ \t]*(?:from[ \t]+([.\w]+)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#;]+))|import[ \t]+([.\w]+))/;
const PY_TYPE_CHECKING = /^([ \t]*)if[ \t]+(?:typing\.)?TYPE_CHECKING[ \t]*:/;
const GO_IMPORT = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/gm;
const MANIFEST_RE = /(^|\/)(package\.json|tsconfig\.json|pyproject\.toml|go\.mod)$/;
const IGNORED_DIRS_RE = /(^|\/)(node_modules|dist|build|vendor|\.next|\.nuxt)\//;
const TEST_FILE_RE = /\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|\/)(__tests__|tests?)\/|(^|\/)test_[^/]*\.py$/;

export const isTestPath = (path: string): boolean => TEST_FILE_RE.test(path);

const BaseImportGraphSchema = z.object({
	version: z.number().int().optional(),
	sha: z.string(),
	imports: z.record(z.string(), z.array(z.string())),
	importedBy: z.record(z.string(), z.array(z.string())),
	typeOnlyImports: z.record(z.string(), z.array(z.string())).optional(),
	lowConfidenceImports: z.record(z.string(), z.array(z.string())).optional(),
	packageRoots: z.array(z.string()).optional(),
});

const VersionedImportGraphSchema = BaseImportGraphSchema.extend({
	version: z.literal(GRAPH_VERSION),
	typeOnlyImports: z.record(z.string(), z.array(z.string())),
	lowConfidenceImports: z.record(z.string(), z.array(z.string())),
	packageRoots: z.array(z.string()),
});

export type ImportGraph = {
	version?: number;
	sha: string;
	imports: Record<string, string[]>;
	importedBy: Record<string, string[]>;
	typeOnlyImports?: Record<string, string[]>;
	lowConfidenceImports?: Record<string, string[]>;
	packageRoots?: string[];
};

type Alias = { root: string; prefix: string; exact: boolean; targets: string[] };

/** Strip JS/TS comments while preserving string literals (`'`, `"`, `` ` ``) and line breaks. */
function stripTsComments(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text.charAt(i);
		if (c === '"' || c === "'" || c === "`") {
			const s = i;
			for (i++; i < text.length && text[i] !== c; i++) {
				if (text[i] === "\\") i++;
			}
			out += text.slice(s, i + 1);
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const e = text.indexOf("*/", i + 2);
			const end = e < 0 ? text.length : e + 2;
			const block = text.slice(i, end);
			out += block.replace(/[^\n]/g, " ");
			i = end - 1;
		} else {
			out += c;
		}
	}
	return out;
}

/** Whether a TS/JS `import <clause> from` or `export <clause> from` clause is strictly type-only. */
export function isTsClauseTypeOnly(clause: string): boolean {
	const trimmed = clause.trim();
	if (!trimmed) return false;
	// Top-level `import type ...` or `export type ...` (but not default import literally named `type`)
	if (/^type(?:\s*\{|\s+\*|\s+[A-Za-z_$])/.test(trimmed)) return true;
	// Pure named brace list `{ type A, type B as C }` (no default import before `{`, no `* as`)
	if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
	const inner = trimmed.slice(1, -1).trim();
	if (!inner) return false;
	const specs = inner
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return specs.length > 0 && specs.every((s) => /^type\s+/.test(s));
}

/** JSONC → JSON: drops comments and trailing commas, leaving string contents (e.g. `"@/*"`) untouched. */
function stripJsonc(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text.charAt(i);
		if (c === '"') {
			const s = i;
			for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
			out += text.slice(s, i + 1);
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			const e = text.indexOf("*/", i + 2);
			i = e < 0 ? text.length : e + 1;
		} else out += c;
	}
	return out.replace(/,(\s*[}\]])/g, "$1");
}

/** tsconfig `compilerOptions.paths` per project root, e.g. web-app: "@/*" → ["./src/*"]. */
async function loadAliases(mirror: string, sha: string, all: readonly string[]): Promise<Alias[]> {
	const out: Alias[] = [];
	for (const f of all.filter((x) => /(^|\/)tsconfig(\.[\w-]+)?\.json$/.test(x))) {
		const raw = await git(mirror, ["show", `${sha}:${f}`]).catch(() => "");
		let cfg: unknown;
		try {
			cfg = JSON.parse(stripJsonc(raw));
		} catch {
			continue;
		}
		const opts = isRecord(cfg) && isRecord(cfg.compilerOptions) ? cfg.compilerOptions : undefined;
		if (!opts || !isRecord(opts.paths)) continue;
		const root = f.split("/").slice(0, -1).join("/");
		const baseUrl = typeof opts.baseUrl === "string" ? opts.baseUrl : ".";
		for (const [k, v] of Object.entries(opts.paths)) {
			if (!Array.isArray(v)) continue;
			out.push({
				root,
				prefix: k.replace(/\*.*$/, ""),
				exact: !k.includes("*"),
				targets: v
					.filter((t): t is string => typeof t === "string")
					.map((t) =>
						[root, baseUrl, t.replace(/\*.*$/, "")]
							.filter((x) => x && x !== ".")
							.join("/")
							.replace(/\/\.\//g, "/")
							.replace(/^\.\//, ""),
					),
			});
		}
	}
	return out;
}

function resolveTs(
	from: string,
	spec: string,
	files: ReadonlySet<string>,
	aliases: readonly Alias[] = [],
): string | undefined {
	if (!spec.startsWith(".")) {
		// TypeScript's choice: the importing project's config, an exact pattern over wildcards, the longest prefix.
		const matching = aliases
			.filter(
				(a) => (a.exact ? spec === a.prefix : spec.startsWith(a.prefix)) && (!a.root || from.startsWith(`${a.root}/`)),
			)
			.sort(
				(a, b) =>
					b.root.length - a.root.length || Number(b.exact) - Number(a.exact) || b.prefix.length - a.prefix.length,
			);
		for (const a of matching)
			for (const t of a.targets) {
				const r = resolveTs("", `./${a.exact ? t : t + spec.slice(a.prefix.length)}`, files);
				if (r) return r;
			}
		return undefined;
	}
	const dir = from.split("/").slice(0, -1);
	const parts = [...dir];
	for (const seg of spec.split("/")) {
		if (seg === "..") parts.pop();
		else if (seg !== ".") parts.push(seg);
	}
	const base = parts.join("/");
	const stripped = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
	for (const c of [
		base,
		...[".ts", ".tsx", ".js", ".jsx", ".mjs"].map((e) => stripped + e),
		...["/index.ts", "/index.tsx", "/index.js"].map((e) => stripped + e),
	])
		if (files.has(c)) return c;
	return undefined;
}

function resolvePy(
	from: string,
	mod: string,
	files: ReadonlySet<string>,
	pyFiles: readonly string[],
): { path: string; lowConfidence?: boolean } | undefined {
	const dots = /^\.+/.exec(mod)?.[0];
	let base: string;
	if (dots) {
		const ups = dots.length;
		const dir = from.split("/").slice(0, -ups);
		base = [...dir, ...mod.slice(ups).split(".").filter(Boolean)].join("/");
	} else base = mod.split(".").join("/");
	const cands = [`${base}.py`, `${base}/__init__.py`];
	for (const c of cands) if (files.has(c)) return { path: c };
	// common layouts for absolute imports: src/<pkg>, backend/src/<pkg> (suffix fallback = low confidence)
	if (!dots)
		for (const c of cands) for (const f of pyFiles) if (f.endsWith(`/${c}`)) return { path: f, lowConfidence: true };
	return undefined;
}

/** `from <mod> import a, b as c`: each name may be a submodule (`<mod>.a`); otherwise the import is of `<mod>`. */
function pyTargets(mod: string, names: string): string[] {
	const subs = names
		.split(",")
		.map((n) => n.trim().split(/\s+/)[0] ?? "")
		.filter((n) => /^\w+$/.test(n))
		.map((n) => (mod.endsWith(".") ? `${mod}${n}` : `${mod}.${n}`));
	return [...subs, mod];
}

/** Extract Python imports line-by-line, distinguishing `if TYPE_CHECKING:` blocks from runtime imports. */
function parsePythonImports(
	from: string,
	text: string,
	files: ReadonlySet<string>,
	pyFiles: readonly string[],
): { valueDeps: Set<string>; typeDeps: Set<string>; lowConfDeps: Set<string> } {
	const valueDeps = new Set<string>();
	const typeDeps = new Set<string>();
	const lowConfDeps = new Set<string>();
	const lines = text.split("\n");
	let tcIndent: number | null = null;
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i] ?? "";
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const indent = raw.length - raw.trimStart().length;
		if (tcIndent !== null && indent <= tcIndent) tcIndent = null;
		const tcMatch = PY_TYPE_CHECKING.exec(raw);
		if (tcMatch) {
			tcIndent = (tcMatch[1] ?? "").length;
			continue;
		}
		// Join parenthesized multi-line `from x import (\n ... \n)`
		let stmt = raw;
		if (/^[ \t]*from[ \t]+[.\w]+[ \t]+import[ \t]+\(/.test(stmt) && !stmt.includes(")")) {
			while (i + 1 < lines.length) {
				i++;
				const next = lines[i] ?? "";
				stmt += ` ${next.replace(/#.*$/, "")}`;
				if (next.includes(")")) break;
			}
		}
		const m = PY_IMPORT_LINE.exec(stmt);
		if (!m) continue;
		const mods = m[4] ? [m[4]] : m[1] ? pyTargets(m[1], m[2] ?? m[3] ?? "") : [];
		const target = tcIndent !== null ? typeDeps : valueDeps;
		for (const mod of mods) {
			const r = resolvePy(from, mod, files, pyFiles);
			if (!r) continue;
			target.add(r.path);
			if (r.lowConfidence) lowConfDeps.add(r.path);
		}
	}
	return { valueDeps, typeDeps, lowConfDeps };
}

/** Detect package/project roots from manifests (`package.json`, `tsconfig.json`, `pyproject.toml`, `go.mod`). */
export function detectPackageRoots(paths: readonly string[]): string[] {
	const roots = new Set<string>();
	for (const p of paths) {
		if (IGNORED_DIRS_RE.test(p)) continue;
		if (!MANIFEST_RE.test(p)) continue;
		const slash = p.lastIndexOf("/");
		roots.add(slash < 0 ? "" : p.slice(0, slash));
	}
	return [...roots].sort();
}

const SRC_CONTAINERS = new Set(["src", "lib", "pkg", "app", "internal", "cmd"]);

/** Architectural module identifier for `filePath` using manifest-detected `packageRoots`. */
export function moduleOf(filePath: string, packageRoots: readonly string[] = []): string {
	if (filePath.endsWith(".go")) {
		const slash = filePath.lastIndexOf("/");
		return slash < 0 ? "." : filePath.slice(0, slash);
	}
	// Deepest matching package root
	let bestRoot = "";
	let matched = false;
	for (const r of packageRoots) {
		if (r === "") {
			if (!matched) {
				bestRoot = "";
				matched = true;
			}
		} else if (filePath.startsWith(`${r}/`) && r.length > bestRoot.length) {
			bestRoot = r;
			matched = true;
		}
	}
	const rel = bestRoot ? filePath.slice(bestRoot.length + 1) : filePath;
	const segs = rel.split("/");
	if (segs.length <= 1) return bestRoot || ".";
	const first = segs[0] ?? "";
	const second = segs[1] ?? "";
	if (SRC_CONTAINERS.has(first)) {
		if (segs.length === 2) return bestRoot ? `${bestRoot}/${first}` : first;
		return bestRoot ? `${bestRoot}/${first}/${second}` : `${first}/${second}`;
	}
	return bestRoot ? `${bestRoot}/${first}` : first;
}

export async function buildImportGraph(mirror: string, sha: string, maxFiles = 20_000): Promise<ImportGraph> {
	const tree = await listBlobs(mirror, sha);
	const allPaths = tree.map((b) => b.path);
	const packageRoots = detectPackageRoots(allPaths);
	const sources = tree
		.filter((b) => /\.(ts|tsx|js|jsx|mjs|py|go)$/.test(b.path) && !/(^|\/)(node_modules|dist|vendor)\//.test(b.path))
		.slice(0, maxFiles);
	const all = sources.map((b) => b.path);
	const files = new Set(all);
	const pyFiles = all.filter((f) => f.endsWith(".py"));
	const goMod = await git(mirror, ["show", `${sha}:go.mod`]).catch(() => "");
	const goModule = /^module\s+(\S+)/m.exec(goMod)?.[1];
	const goDirs = new Map<string, string[]>();
	for (const f of all)
		if (f.endsWith(".go")) {
			const d = f.split("/").slice(0, -1).join("/");
			goDirs.set(d, [...(goDirs.get(d) ?? []), f]);
		}
	const aliases = await loadAliases(mirror, sha, allPaths);
	const imports: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	const typeOnlyImports: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	const lowConfidenceImports: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	await readBlobs(
		mirror,
		sources.filter((b) => b.size <= 500_000),
		(b, text) => {
			const f = b.path;
			const valueDeps = new Set<string>();
			const typeDeps = new Set<string>();
			const lowConfDeps = new Set<string>();
			if (/\.(ts|tsx|js|jsx|mjs)$/.test(f)) {
				const clean = stripTsComments(text);
				for (const m of clean.matchAll(TS_FROM_IMPORT)) {
					const clause = m[2] ?? "";
					const spec = m[3];
					if (!spec) continue;
					const r = resolveTs(f, spec, files, aliases);
					if (!r) continue;
					if (isTsClauseTypeOnly(clause)) typeDeps.add(r);
					else valueDeps.add(r);
				}
				for (const m of clean.matchAll(TS_SIDE_OR_DYN_IMPORT)) {
					const spec = m[1];
					if (!spec) continue;
					const r = resolveTs(f, spec, files, aliases);
					if (r) valueDeps.add(r);
				}
			} else if (f.endsWith(".py")) {
				const py = parsePythonImports(f, text, files, pyFiles);
				for (const d of py.valueDeps) valueDeps.add(d);
				for (const d of py.typeDeps) typeDeps.add(d);
				for (const d of py.lowConfDeps) lowConfDeps.add(d);
			} else if (f.endsWith(".go") && goModule) {
				for (const m of text.matchAll(GO_IMPORT)) {
					const p = m[1];
					if (!p) continue;
					const dir = p === goModule ? "" : p.startsWith(`${goModule}/`) ? p.slice(goModule.length + 1) : undefined;
					if (dir === undefined) continue;
					for (const g of goDirs.get(dir) ?? []) valueDeps.add(g);
				}
			}
			valueDeps.delete(f);
			typeDeps.delete(f);
			lowConfDeps.delete(f);
			const combined = new Set([...valueDeps, ...typeDeps]);
			if (combined.size) imports[f] = [...combined].sort();
			const onlyTypes = [...typeDeps].filter((d) => !valueDeps.has(d)).sort();
			if (onlyTypes.length) typeOnlyImports[f] = onlyTypes;
			const onlyLow = [...lowConfDeps].filter((d) => combined.has(d)).sort();
			if (onlyLow.length) lowConfidenceImports[f] = onlyLow;
		},
	);
	const importedBy: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	for (const [f, ds] of Object.entries(imports))
		for (const d of ds) {
			const list = Object.hasOwn(importedBy, d) ? importedBy[d] : undefined;
			if (list) list.push(f);
			else importedBy[d] = [f];
		}
	return { version: GRAPH_VERSION, sha, imports, importedBy, typeOnlyImports, lowConfidenceImports, packageRoots };
}

const KEEP_GRAPHS = 8;
const MAX_MEM_GRAPHS = 4;
const graphMemCache = new Map<string, ImportGraph>();
const inFlightGraphs = new Map<string, Promise<ImportGraph | undefined>>();

function rememberGraph(key: string, g: ImportGraph): ImportGraph {
	graphMemCache.delete(key);
	graphMemCache.set(key, g);
	while (graphMemCache.size > MAX_MEM_GRAPHS) {
		const oldest = graphMemCache.keys().next().value;
		if (oldest === undefined) break;
		graphMemCache.delete(oldest);
	}
	return g;
}

/** Import graph at `sha`, cached in memory + on disk under `cacheRoot` per repo (deduplicates concurrent builds). */
export async function graphFor(
	mirror: string,
	sha: string,
	repo: string,
	cacheRoot: string,
): Promise<ImportGraph | undefined> {
	const dir = join(cacheRoot, repo.replace("/", "__"));
	const file = join(dir, `imports-v${GRAPH_VERSION}-${sha}.json`);
	const mem = graphMemCache.get(file);
	if (mem) return rememberGraph(file, mem);
	const existing = inFlightGraphs.get(file);
	if (existing) return existing;

	const work = (async (): Promise<ImportGraph | undefined> => {
		const cached = await fs
			.readFile(file, "utf8")
			.then((t) => VersionedImportGraphSchema.parse(JSON.parse(t)))
			.catch(() => undefined);
		if (cached) {
			await fs.utimes(file, new Date(), new Date()).catch(() => undefined);
			return rememberGraph(file, cached);
		}
		const g = await buildImportGraph(mirror, sha).catch(() => undefined);
		if (!g) return undefined;
		try {
			await fs.mkdir(dir, { recursive: true });
			const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
			await fs.writeFile(tmp, JSON.stringify(g));
			await fs.rename(tmp, file).catch(async (e: unknown) => {
				await fs.rm(tmp, { force: true });
				throw e;
			});
			const published = await Promise.all(
				(await fs.readdir(dir))
					.filter((f) => /^imports(?:-v\d+)?-[0-9a-f]+\.json$/.test(f))
					.map(async (f) => ({ f, t: (await fs.stat(join(dir, f)).catch(() => undefined))?.mtimeMs ?? 0 })),
			);
			published.sort((a, b) => b.t - a.t);
			for (const { f } of published.slice(KEEP_GRAPHS)) await fs.rm(join(dir, f), { force: true });
		} catch {
			/* the graph is still usable without the cache */
		}
		return rememberGraph(file, g);
	})();

	inFlightGraphs.set(file, work);
	try {
		return await work;
	} finally {
		if (inFlightGraphs.get(file) === work) inFlightGraphs.delete(file);
	}
}

/** Files that (transitively, up to `depth`) import any of `changed`. Excludes the changed files themselves. */
export function whoUses(
	g: ImportGraph,
	changed: readonly string[],
	depth = 2,
): { file: string; via: string; hops: number }[] {
	const changedSet = new Set(changed);
	const seen = new Map<string, { via: string; hops: number }>();
	let frontier = changed.map((c) => ({ file: c, via: c }));
	for (let hop = 1; hop <= depth && frontier.length > 0; hop++) {
		const next: { file: string; via: string }[] = [];
		for (const { file, via } of frontier) {
			const callers = Object.hasOwn(g.importedBy, file) ? (g.importedBy[file] ?? []) : [];
			for (const u of callers) {
				if (changedSet.has(u) || seen.has(u)) continue;
				seen.set(u, { via, hops: hop });
				next.push({ file: u, via });
			}
		}
		frontier = next;
	}
	return [...seen.entries()]
		.map(([file, v]) => ({ file, ...v }))
		.sort((a, b) => a.hops - b.hops || a.file.localeCompare(b.file));
}

export type FileEdgeSample = { from: string; to: string; typeOnly: boolean; lowConfidence?: boolean };

export type ModuleEdgeFact = {
	id: string;
	from: string;
	to: string;
	isNewModuleEdge: boolean;
	typeOnly: boolean;
	lowConfidence: boolean;
	mutualAtHead: boolean;
	mutualValueAtHead: boolean;
	reverseAtBase: boolean;
	sourceOutDegreeAtBase: number;
	fileEdges: FileEdgeSample[];
};

export type MutualModulePair = {
	id: string;
	a: string;
	b: string;
	isNewPair: boolean;
	valueBothWays: boolean;
	aToBTypeOnly: boolean;
	bToATypeOnly: boolean;
	aToBSamples: FileEdgeSample[];
	bToASamples: FileEdgeSample[];
};

export type FileCycleFact = {
	id: string;
	kind: "new" | "grown";
	files: string[];
};

export type FileDegreeDelta = {
	path: string;
	module: string;
	fanInBase: number;
	fanInHead: number;
	fanOutBase: number;
	fanOutHead: number;
};

export type GraphDiff = {
	newModuleEdges: ModuleEdgeFact[];
	mutualModulePairs: MutualModulePair[];
	fileValueCycles: FileCycleFact[];
	degrees: FileDegreeDelta[];
	highFanInHubs: { path: string; module: string; fanInHead: number; fanInBase: number }[];
	hasGoFiles: boolean;
	hasLowConfidencePython: boolean;
	hasStructuralAnomaly: boolean;
};

/** Tarjan strongly connected components (size >= 2) on a directed adjacency map. */
export function findValueCycles(adj: ReadonlyMap<string, readonly string[]>): string[][] {
	let index = 0;
	const indices = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const sccs: string[][] = [];

	const strongConnect = (v: string) => {
		indices.set(v, index);
		lowlink.set(v, index);
		index++;
		stack.push(v);
		onStack.add(v);
		for (const w of adj.get(v) ?? []) {
			if (!indices.has(w)) {
				strongConnect(w);
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
			}
		}
		if (lowlink.get(v) === indices.get(v)) {
			const comp: string[] = [];
			for (;;) {
				const w = stack.pop();
				if (w === undefined) break;
				onStack.delete(w);
				comp.push(w);
				if (w === v) break;
			}
			if (comp.length >= 2) sccs.push(comp.sort());
		}
	};

	for (const v of [...adj.keys()].sort()) {
		if (!indices.has(v)) strongConnect(v);
	}
	return sccs.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? "") || a.length - b.length);
}

/**
 * Diff `base` vs `head` import graphs for architectural analysis:
 * - maps `base` paths through `renamedFrom` (newPath → oldPath) before diffing;
 * - excludes test files, `skipped`, and `excluded` from fan-in, edges, and cycle detection;
 * - runs Tarjan SCC strictly on non-Go **value** edges (avoiding fake `import type` runtime cycles);
 * - keeps type-only edges in module-edge facts for upward/layer boundary checks;
 * - separates file-level value cycles from directory/module-level bidirectional pairs.
 */
export function diffImportGraphs(
	base: ImportGraph | undefined,
	head: ImportGraph,
	opts: {
		renamedFrom?: Readonly<Record<string, string>>;
		skipped?: ReadonlySet<string>;
		excluded?: ReadonlySet<string>;
		changedPaths?: readonly string[];
	} = {},
): GraphDiff {
	const skipped = opts.skipped ?? new Set<string>();
	const excluded = opts.excluded ?? new Set<string>();
	const oldToNew = new Map<string, string>();
	for (const [n, o] of Object.entries(opts.renamedFrom ?? {})) oldToNew.set(o, n);
	const mapBase = (p: string) => oldToNew.get(p) ?? p;
	const keepProd = (p: string) => !isTestPath(p) && !skipped.has(p) && !excluded.has(p);
	const roots = head.packageRoots && head.packageRoots.length > 0 ? head.packageRoots : (base?.packageRoots ?? []);
	const modOf = (p: string) => moduleOf(p, roots);

	const typeSetOf = (g: ImportGraph | undefined, f: string): ReadonlySet<string> => {
		const map = g?.typeOnlyImports;
		const list = map && Object.hasOwn(map, f) ? map[f] : undefined;
		return new Set(list ?? []);
	};
	const lowSetOf = (g: ImportGraph | undefined, f: string): ReadonlySet<string> => {
		const map = g?.lowConfidenceImports;
		const list = map && Object.hasOwn(map, f) ? map[f] : undefined;
		return new Set(list ?? []);
	};

	// Build normalized base edges (mapped to head names)
	const baseAllEdges = new Set<string>();
	const baseValAdj = new Map<string, string[]>();
	const baseFanIn = new Map<string, number>();
	const baseFanOut = new Map<string, number>();
	const baseModAll = new Set<string>();
	const baseModVal = new Set<string>();
	const baseModOut = new Map<string, Set<string>>();

	if (base) {
		for (const [rawFrom, ds] of Object.entries(base.imports)) {
			const from = mapBase(rawFrom);
			if (!keepProd(from)) continue;
			const tSet = typeSetOf(base, rawFrom);
			const fromMod = modOf(from);
			let outCount = 0;
			const vals: string[] = [];
			for (const rawTo of ds) {
				const to = mapBase(rawTo);
				if (to === from || !keepProd(to)) continue;
				const typeOnly = tSet.has(rawTo);
				baseAllEdges.add(`${from}\0${to}`);
				outCount++;
				baseFanIn.set(to, (baseFanIn.get(to) ?? 0) + 1);
				if (!typeOnly && !from.endsWith(".go") && !to.endsWith(".go")) vals.push(to);
				const toMod = modOf(to);
				if (fromMod !== toMod) {
					baseModAll.add(`${fromMod}\0${toMod}`);
					if (!typeOnly) baseModVal.add(`${fromMod}\0${toMod}`);
					const outs = baseModOut.get(fromMod) ?? new Set<string>();
					outs.add(toMod);
					baseModOut.set(fromMod, outs);
				}
			}
			baseFanOut.set(from, (baseFanOut.get(from) ?? 0) + outCount);
			if (vals.length) baseValAdj.set(from, [...new Set([...(baseValAdj.get(from) ?? []), ...vals])]);
		}
	}

	// Build head edges & detect new edges
	const headValAdj = new Map<string, string[]>();
	const headFanIn = new Map<string, number>();
	const headFanOut = new Map<string, number>();
	const headModAll = new Map<string, FileEdgeSample[]>();
	const headModVal = new Set<string>();
	const newModSamples = new Map<string, FileEdgeSample[]>();
	let hasGoFiles = false;
	let hasLowConfidencePython = false;

	const changedSet = new Set(opts.changedPaths ?? []);
	const touchedModPairs = new Set<string>();

	for (const [from, ds] of Object.entries(head.imports)) {
		if (!keepProd(from)) continue;
		if (from.endsWith(".go")) hasGoFiles = true;
		const tSet = typeSetOf(head, from);
		const lSet = lowSetOf(head, from);
		const fromMod = modOf(from);
		let outCount = 0;
		const vals: string[] = [];
		for (const to of ds) {
			if (to === from || !keepProd(to)) continue;
			if (to.endsWith(".go")) hasGoFiles = true;
			const typeOnly = tSet.has(to);
			const lowConfidence = lSet.has(to);
			if (lowConfidence) hasLowConfidencePython = true;
			outCount++;
			headFanIn.set(to, (headFanIn.get(to) ?? 0) + 1);
			if (!typeOnly && !from.endsWith(".go") && !to.endsWith(".go")) vals.push(to);
			const toMod = modOf(to);
			if (fromMod !== toMod) {
				const mk = `${fromMod}\0${toMod}`;
				const sample: FileEdgeSample = { from, to, typeOnly, ...(lowConfidence ? { lowConfidence: true } : {}) };
				const list = headModAll.get(mk) ?? [];
				list.push(sample);
				headModAll.set(mk, list);
				if (!typeOnly) headModVal.add(mk);
				if (changedSet.has(from) || changedSet.has(to)) touchedModPairs.add(mk);
				if (!baseAllEdges.has(`${from}\0${to}`)) {
					const nlist = newModSamples.get(mk) ?? [];
					nlist.push(sample);
					newModSamples.set(mk, nlist);
				}
			}
		}
		headFanOut.set(from, outCount);
		if (vals.length) headValAdj.set(from, vals);
	}

	// File-level value cycles (Tarjan SCC on value edges only, non-Go)
	const baseCycles = base ? findValueCycles(baseValAdj) : [];
	const headCycles = findValueCycles(headValAdj);
	const rawFileCycles: Omit<FileCycleFact, "id">[] = [];
	for (const hc of headCycles) {
		const hSet = new Set(hc);
		const exactBase = baseCycles.some((bc) => bc.length === hc.length && bc.every((f) => hSet.has(f)));
		if (exactBase) continue;
		const grewBase = baseCycles.some((bc) => bc.length < hc.length && bc.every((f) => hSet.has(f)));
		rawFileCycles.push({ kind: grewBase ? "grown" : "new", files: hc });
	}
	const fileValueCycles: FileCycleFact[] = rawFileCycles.map((c, idx) => ({ id: `CYC${idx + 1}`, ...c }));

	// New / augmented cross-module edges
	const rawEdges: Omit<ModuleEdgeFact, "id">[] = [];
	for (const [mk, samples] of newModSamples.entries()) {
		const [from, to] = mk.split("\0") as [string, string];
		const revKey = `${to}\0${from}`;
		const allAtHead = headModAll.get(mk) ?? samples;
		const typeOnly = allAtHead.every((e) => e.typeOnly);
		const lowConfidence = samples.every((e) => e.lowConfidence === true);
		const isNewModuleEdge = !baseModAll.has(mk);
		const mutualAtHead = headModAll.has(revKey);
		const mutualValueAtHead = headModVal.has(mk) && headModVal.has(revKey);
		const reverseAtBase = baseModAll.has(revKey);
		const sourceOutDegreeAtBase = baseModOut.get(from)?.size ?? 0;
		rawEdges.push({
			from,
			to,
			isNewModuleEdge,
			typeOnly,
			lowConfidence,
			mutualAtHead,
			mutualValueAtHead,
			reverseAtBase,
			sourceOutDegreeAtBase,
			fileEdges: samples.slice(0, 6),
		});
	}
	rawEdges.sort(
		(a, b) =>
			Number(b.mutualAtHead && b.isNewModuleEdge) - Number(a.mutualAtHead && a.isNewModuleEdge) ||
			Number(b.mutualValueAtHead) - Number(a.mutualValueAtHead) ||
			Number(b.isNewModuleEdge) - Number(a.isNewModuleEdge) ||
			Number(a.typeOnly) - Number(b.typeOnly) ||
			a.from.localeCompare(b.from) ||
			a.to.localeCompare(b.to),
	);
	const newModuleEdges: ModuleEdgeFact[] = rawEdges.map((e, idx) => ({ id: `E${idx + 1}`, ...e }));

	// Directory/module-level bidirectional pairs touched by PR (clearly separated from file cycles)
	const seenPair = new Set<string>();
	const rawPairs: Omit<MutualModulePair, "id">[] = [];
	for (const mk of headModAll.keys()) {
		const [a, b] = mk.split("\0") as [string, string];
		const rev = `${b}\0${a}`;
		if (!headModAll.has(rev)) continue;
		const canon = a < b ? `${a}\0${b}` : `${b}\0${a}`;
		if (seenPair.has(canon)) continue;
		seenPair.add(canon);
		const [m1, m2] = a < b ? [a, b] : [b, a];
		const k12 = `${m1}\0${m2}`;
		const k21 = `${m2}\0${m1}`;
		// Include only pairs touched by the PR (new edge or changed file on either side)
		if (!newModSamples.has(k12) && !newModSamples.has(k21) && !touchedModPairs.has(k12) && !touchedModPairs.has(k21)) {
			continue;
		}
		const isNewPair = !(baseModAll.has(k12) && baseModAll.has(k21));
		const aToB = headModAll.get(k12) ?? [];
		const bToA = headModAll.get(k21) ?? [];
		const aToBTypeOnly = !headModVal.has(k12);
		const bToATypeOnly = !headModVal.has(k21);
		rawPairs.push({
			a: m1,
			b: m2,
			isNewPair,
			valueBothWays: !aToBTypeOnly && !bToATypeOnly,
			aToBTypeOnly,
			bToATypeOnly,
			aToBSamples: aToB.slice(0, 4),
			bToASamples: bToA.slice(0, 4),
		});
	}
	rawPairs.sort(
		(x, y) =>
			Number(y.isNewPair) - Number(x.isNewPair) ||
			Number(y.valueBothWays) - Number(x.valueBothWays) ||
			x.a.localeCompare(y.a) ||
			x.b.localeCompare(y.b),
	);
	const mutualModulePairs: MutualModulePair[] = rawPairs.map((p, idx) => ({ id: `M${idx + 1}`, ...p }));

	// Degree deltas for changed production files
	const degrees: FileDegreeDelta[] = (opts.changedPaths ?? [])
		.filter(keepProd)
		.map((path) => ({
			path,
			module: modOf(path),
			fanInBase: baseFanIn.get(path) ?? 0,
			fanInHead: headFanIn.get(path) ?? 0,
			fanOutBase: baseFanOut.get(path) ?? 0,
			fanOutHead: headFanOut.get(path) ?? 0,
		}))
		.sort(
			(a, b) =>
				Math.abs(b.fanInHead - b.fanInBase) +
					Math.abs(b.fanOutHead - b.fanOutBase) -
					(Math.abs(a.fanInHead - a.fanInBase) + Math.abs(a.fanOutHead - a.fanOutBase)) ||
				b.fanInHead - a.fanInHead ||
				a.path.localeCompare(b.path),
		);

	// High-fan-in hubs touched or imported by changed files
	const hubCandidates = new Set<string>();
	for (const p of changedSet) {
		if (!keepProd(p)) continue;
		hubCandidates.add(p);
		for (const dep of head.imports[p] ?? []) if (keepProd(dep)) hubCandidates.add(dep);
	}
	const highFanInHubs = [...hubCandidates]
		.map((path) => ({
			path,
			module: modOf(path),
			fanInHead: headFanIn.get(path) ?? 0,
			fanInBase: baseFanIn.get(path) ?? 0,
		}))
		.filter((h) => h.fanInHead >= 5)
		.sort((a, b) => b.fanInHead - a.fanInHead || a.path.localeCompare(b.path))
		.slice(0, 10);

	const hasStructuralAnomaly =
		fileValueCycles.length > 0 ||
		mutualModulePairs.some((p) => p.isNewPair) ||
		newModuleEdges.filter((e) => e.isNewModuleEdge && !e.typeOnly).length >= 2;

	return {
		newModuleEdges,
		mutualModulePairs,
		fileValueCycles,
		degrees,
		highFanInHubs,
		hasGoFiles,
		hasLowConfidencePython,
		hasStructuralAnomaly,
	};
}

const DEFAULT_GRAPH_FILE = "atlas-default.json";

/** Persist the default-branch import graph separately from PR `imports-<sha>.json` so pruning never evicts it. */
export async function saveDefaultGraph(repo: string, graph: ImportGraph, cacheRoot: string): Promise<void> {
	const dir = join(cacheRoot, repo.replace("/", "__"));
	const file = join(dir, DEFAULT_GRAPH_FILE);
	await fs.mkdir(dir, { recursive: true });
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	await fs.writeFile(tmp, JSON.stringify(graph));
	await fs.rename(tmp, file).catch(async (e: unknown) => {
		await fs.rm(tmp, { force: true });
		throw e;
	});
}

/** Load Atlas's cached default-branch import graph for `repo`, if present. */
export async function loadDefaultGraph(
	repo: string,
	cacheRoot: string,
): Promise<{ graph: ImportGraph; mtimeMs: number } | undefined> {
	const file = join(cacheRoot, repo.replace("/", "__"), DEFAULT_GRAPH_FILE);
	try {
		const [st, raw] = await Promise.all([fs.stat(file), fs.readFile(file, "utf8")]);
		const rawGraph = BaseImportGraphSchema.parse(JSON.parse(raw));
		const graph: ImportGraph = {
			sha: rawGraph.sha,
			imports: rawGraph.imports,
			importedBy: rawGraph.importedBy,
			...(rawGraph.version !== undefined ? { version: rawGraph.version } : {}),
			...(rawGraph.typeOnlyImports !== undefined ? { typeOnlyImports: rawGraph.typeOnlyImports } : {}),
			...(rawGraph.lowConfidenceImports !== undefined ? { lowConfidenceImports: rawGraph.lowConfidenceImports } : {}),
			...(rawGraph.packageRoots !== undefined ? { packageRoots: rawGraph.packageRoots } : {}),
		};
		return { graph, mtimeMs: st.mtimeMs };
	} catch {
		return undefined;
	}
}
