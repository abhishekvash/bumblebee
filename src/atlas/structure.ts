/**
 * Atlas, part 2: structural index + APPROXIMATE blast radius (no LLM).
 *
 * An import graph of the default branch, built from static import statements (TS/JS `import`/`require`/`export from`,
 * Python `import`/`from … import`, Go `import` of in-module packages). `whoUses(paths)` returns files that import any
 * of the changed files, transitively up to `depth`. Labelled approximate: runtime dispatch, DI, dynamic imports,
 * reflection, and Terraform/infra relations are not visible to it.
 */
import { git } from "../git/workspace.ts";
import { listBlobs, readBlobs } from "../index/blobs.ts";

// Bounded gaps keep the scan linear on import-free text; `import\s*\(?['"]` covers side-effect and dynamic imports.
const TS_IMPORT =
	/\b(?:import\s[^'";]{0,4000}?from\s*|import\s*\(?\s*|require\s*\(\s*|export\s[^'";]{0,4000}?from\s*)['"]([^'"\n]+)['"]/g;
const PY_IMPORT = /^[ \t]*(?:from[ \t]+([.\w]+)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#;]+))|import[ \t]+([.\w]+))/gm;
const GO_IMPORT = /^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/gm;

export type ImportGraph = { sha: string; imports: Record<string, string[]>; importedBy: Record<string, string[]> };

type Alias = { root: string; prefix: string; exact: boolean; targets: string[] };

/** JSONC → JSON: drops comments and trailing commas, leaving string contents (e.g. `"@/*"`) untouched. */
function stripJsonc(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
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

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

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
	const relative = mod.startsWith(".");
	let base: string;
	if (relative) {
		const ups = mod.match(/^\.+/)![0].length;
		const dir = from.split("/").slice(0, -ups);
		base = [...dir, ...mod.slice(ups).split(".").filter(Boolean)].join("/");
	} else base = mod.split(".").join("/");
	const cands = [`${base}.py`, `${base}/__init__.py`];
	for (const c of cands) if (files.has(c)) return c;
	// common layouts for absolute imports: src/<pkg>, backend/src/<pkg>
	if (!relative) for (const c of cands) for (const f of pyFiles) if (f.endsWith(`/${c}`)) return f;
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
	const imports: Record<string, string[]> = Object.create(null);
	await readBlobs(
		mirror,
		sources.filter((b) => b.size <= 500_000),
		(b, text) => {
			const f = b.path;
			const deps = new Set<string>();
			if (/\.(ts|tsx|js|jsx|mjs)$/.test(f))
				for (const m of text.matchAll(TS_IMPORT)) {
					const r = resolveTs(f, m[1]!, files, aliases);
					if (r) deps.add(r);
				}
			else if (f.endsWith(".py"))
				for (const m of text.matchAll(PY_IMPORT)) {
					const mods = m[4] ? [m[4]] : pyTargets(m[1]!, m[2] ?? m[3] ?? "");
					for (const mod of mods) {
						const r = resolvePy(f, mod, files, pyFiles);
						if (r) deps.add(r);
					}
				}
			else if (f.endsWith(".go") && goModule)
				for (const m of text.matchAll(GO_IMPORT)) {
					const p = m[1]!;
					const dir = p === goModule ? "" : p.startsWith(`${goModule}/`) ? p.slice(goModule.length + 1) : undefined;
					if (dir === undefined) continue;
					for (const g of goDirs.get(dir) ?? []) deps.add(g);
				}
			deps.delete(f);
			if (deps.size) imports[f] = [...deps];
		},
	);
	const importedBy: Record<string, string[]> = Object.create(null);
	for (const [f, ds] of Object.entries(imports))
		for (const d of ds) {
			if (!Object.hasOwn(importedBy, d)) importedBy[d] = [];
			importedBy[d]!.push(f);
		}
	return { sha, imports, importedBy };
}

/** Files that (transitively, up to `depth`) import any of `changed`. Excludes the changed files themselves. */
export function whoUses(
	g: ImportGraph,
	changed: readonly string[],
	depth = 2,
): { file: string; via: string; hops: number }[] {
	const seen = new Map<string, { via: string; hops: number }>();
	let frontier = changed.map((c) => ({ file: c, via: c }));
	for (let hop = 1; hop <= depth && frontier.length; hop++) {
		const next: { file: string; via: string }[] = [];
		for (const { file, via } of frontier) {
			for (const u of Object.hasOwn(g.importedBy, file) ? g.importedBy[file]! : []) {
				if (changed.includes(u) || seen.has(u)) continue;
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

export function blastRadiusContext(g: ImportGraph, changed: readonly string[], max = 15): string {
	const users = whoUses(g, changed, 2);
	if (users.length === 0) return "";
	const lines = users
		.slice(0, max)
		.map((u) => `- \`${u.file}\` (imports \`${u.via}\`${u.hops > 1 ? `, ${u.hops} hops` : ""})`);
	return `Approximate blast radius (static imports only; misses dynamic dispatch/DI): ${users.length} file(s) depend on the changed files.\n${lines.join("\n")}${users.length > max ? `\n- …and ${users.length - max} more` : ""}`;
}
