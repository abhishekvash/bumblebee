/**
 * Static import graph of a revision (no LLM), plus on-disk per-SHA caching.
 *
 * Built from static import statements (TS/JS `import`/`require`/`export from` with tsconfig `paths` aliases,
 * Python `import`/`from … import`, Go `import` of in-module packages). Used by the review plan for grouping concerns
 * and building cross-area interface slices for the Opus hunter.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isRecord } from "../core/errors.ts";
import { git } from "../git/workspace.ts";
import { listBlobs, readBlobs } from "./blobs.ts";

// Bounded gaps keep the scan linear on import-free text; `import\s*\(?['"]` covers side-effect and dynamic imports.
const TS_IMPORT =
	/\b(?:import\s[^'";]{0,4000}?from\s*|import\s*\(?\s*|require\s*\(\s*|export\s[^'";]{0,4000}?from\s*)['"]([^'"\n]+)['"]/g;
const PY_IMPORT = /^[ \t]*(?:from[ \t]+([.\w]+)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#;]+))|import[ \t]+([.\w]+))/gm;
const GO_IMPORT = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/gm;

const ImportGraphSchema = z.object({
	sha: z.string(),
	imports: z.record(z.string(), z.array(z.string())),
	importedBy: z.record(z.string(), z.array(z.string())),
});

export type ImportGraph = z.infer<typeof ImportGraphSchema>;

type Alias = { root: string; prefix: string; exact: boolean; targets: string[] };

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
): string | undefined {
	const dots = /^\.+/.exec(mod)?.[0];
	let base: string;
	if (dots) {
		const ups = dots.length;
		const dir = from.split("/").slice(0, -ups);
		base = [...dir, ...mod.slice(ups).split(".").filter(Boolean)].join("/");
	} else base = mod.split(".").join("/");
	const cands = [`${base}.py`, `${base}/__init__.py`];
	for (const c of cands) if (files.has(c)) return c;
	// common layouts for absolute imports: src/<pkg>, backend/src/<pkg>
	if (!dots) for (const c of cands) for (const f of pyFiles) if (f.endsWith(`/${c}`)) return f;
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

export async function buildImportGraph(mirror: string, sha: string, maxFiles = 20_000): Promise<ImportGraph> {
	const tree = await listBlobs(mirror, sha);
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
	const aliases = await loadAliases(
		mirror,
		sha,
		tree.map((b) => b.path),
	);
	const imports: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	await readBlobs(
		mirror,
		sources.filter((b) => b.size <= 500_000),
		(b, text) => {
			const f = b.path;
			const deps = new Set<string>();
			if (/\.(ts|tsx|js|jsx|mjs)$/.test(f))
				for (const m of text.matchAll(TS_IMPORT)) {
					const spec = m[1];
					if (!spec) continue;
					const r = resolveTs(f, spec, files, aliases);
					if (r) deps.add(r);
				}
			else if (f.endsWith(".py"))
				for (const m of text.matchAll(PY_IMPORT)) {
					const mods = m[4] ? [m[4]] : m[1] ? pyTargets(m[1], m[2] ?? m[3] ?? "") : [];
					for (const mod of mods) {
						const r = resolvePy(f, mod, files, pyFiles);
						if (r) deps.add(r);
					}
				}
			else if (f.endsWith(".go") && goModule)
				for (const m of text.matchAll(GO_IMPORT)) {
					const p = m[1];
					if (!p) continue;
					const dir = p === goModule ? "" : p.startsWith(`${goModule}/`) ? p.slice(goModule.length + 1) : undefined;
					if (dir === undefined) continue;
					for (const g of goDirs.get(dir) ?? []) deps.add(g);
				}
			deps.delete(f);
			if (deps.size) imports[f] = [...deps];
		},
	);
	const importedBy: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
	for (const [f, ds] of Object.entries(imports))
		for (const d of ds) {
			const list = Object.hasOwn(importedBy, d) ? importedBy[d] : undefined;
			if (list) list.push(f);
			else importedBy[d] = [f];
		}
	return { sha, imports, importedBy };
}

const KEEP_GRAPHS = 8;

/** Import graph at `sha`, cached on disk under `cacheRoot` per repo (newest KEEP_GRAPHS SHAs kept). Best-effort. */
export async function graphFor(
	mirror: string,
	sha: string,
	repo: string,
	cacheRoot: string,
): Promise<ImportGraph | undefined> {
	const dir = join(cacheRoot, repo.replace("/", "__"));
	const file = join(dir, `imports-${sha}.json`);
	const cached = await fs
		.readFile(file, "utf8")
		.then((t) => ImportGraphSchema.parse(JSON.parse(t)))
		.catch(() => undefined);
	if (cached) {
		await fs.utimes(file, new Date(), new Date()).catch(() => undefined);
		return cached;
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
				.filter((f) => /^imports-[0-9a-f]+\.json$/.test(f))
				.map(async (f) => ({ f, t: (await fs.stat(join(dir, f)).catch(() => undefined))?.mtimeMs ?? 0 })),
		);
		published.sort((a, b) => b.t - a.t);
		for (const { f } of published.slice(KEEP_GRAPHS)) await fs.rm(join(dir, f), { force: true });
	} catch {
		/* the graph is still usable without the cache */
	}
	return g;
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
		const graph = ImportGraphSchema.parse(JSON.parse(raw));
		return { graph, mtimeMs: st.mtimeMs };
	} catch {
		return undefined;
	}
}
