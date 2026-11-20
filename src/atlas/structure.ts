/**
 * Atlas, part 2: structural index + APPROXIMATE blast radius (no LLM).
 *
 * An import graph of the default branch, built from static import statements (TS/JS `import`/`require`/`export from`,
 * Python `import`/`from … import`, Go `import` of in-module packages). `whoUses(paths)` returns files that import any
 * of the changed files, transitively up to `depth`. Labelled approximate: runtime dispatch, DI, dynamic imports,
 * reflection, and Terraform/infra relations are not visible to it.
 */
import { git } from "../git/workspace.ts";

const TS_IMPORT = /(?:import\s[^'"]*?from\s*|import\s*\(|require\s*\(|export\s[^'"]*?from\s*)['"]([^'"]+)['"]/g;
const PY_IMPORT = /^\s*(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/gm;
const GO_IMPORT = /^\s*(?:import\s+)?(?:\w+\s+)?"([^"]+)"\s*$/gm;

export type ImportGraph = { sha: string; imports: Record<string, string[]>; importedBy: Record<string, string[]> };

type Alias = { root: string; prefix: string; targets: string[] };

/** tsconfig `compilerOptions.paths` per project root, e.g. web-app: "@/*" → ["./src/*"]. */
async function loadAliases(mirror: string, sha: string, all: readonly string[]): Promise<Alias[]> {
	const out: Alias[] = [];
	for (const f of all.filter((x) => /(^|\/)tsconfig(\.[\w-]+)?\.json$/.test(x))) {
		const raw = await git(mirror, ["show", `${sha}:${f}`]).catch(() => "");
		let cfg: { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
		try {
			cfg = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\/|(^|[^:"])\/\/.*$/gm, "$1").replace(/,(\s*[}\]])/g, "$1"));
		} catch {
			continue;
		}
		const root = f.split("/").slice(0, -1).join("/");
		const baseUrl = cfg.compilerOptions?.baseUrl ?? ".";
		for (const [k, v] of Object.entries(cfg.compilerOptions?.paths ?? {})) {
			out.push({
				root,
				prefix: k.replace(/\*$/, ""),
				targets: v.map((t) =>
					[root, baseUrl, t.replace(/\*$/, "")]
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
		for (const a of aliases) {
			if (!spec.startsWith(a.prefix) || (a.root && !from.startsWith(`${a.root}/`))) continue;
			for (const t of a.targets) {
				const r = resolveTs("", `./${t}${spec.slice(a.prefix.length)}`, files);
				if (r) return r;
			}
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

function resolvePy(from: string, mod: string, files: ReadonlySet<string>): string | undefined {
	let base: string;
	if (mod.startsWith(".")) {
		const ups = mod.match(/^\.+/)![0].length;
		const dir = from.split("/").slice(0, -ups);
		base = [...dir, ...mod.slice(ups).split(".").filter(Boolean)].join("/");
	} else base = mod.split(".").join("/");
	for (const c of [`${base}.py`, `${base}/__init__.py`]) {
		if (files.has(c)) return c;
		// common layouts: src/<pkg>, backend/src/<pkg>
		for (const f of files) if (f.endsWith(`/${c}`)) return f;
	}
	return undefined;
}

export async function buildImportGraph(mirror: string, sha: string, maxFiles = 20_000): Promise<ImportGraph> {
	const all = (await git(mirror, ["ls-tree", "-r", "--name-only", sha]))
		.split("\n")
		.filter((f) => /\.(ts|tsx|js|jsx|mjs|py|go)$/.test(f) && !/(^|\/)(node_modules|dist|vendor)\//.test(f))
		.slice(0, maxFiles);
	const files = new Set(all);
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
		(await git(mirror, ["ls-tree", "-r", "--name-only", sha])).split("\n"),
	);
	const imports: Record<string, string[]> = {};
	for (const f of all) {
		const text = await git(mirror, ["show", `${sha}:${f}`]).catch(() => "");
		if (text.length > 500_000) continue;
		const deps = new Set<string>();
		if (/\.(ts|tsx|js|jsx|mjs)$/.test(f))
			for (const m of text.matchAll(TS_IMPORT)) {
				const r = resolveTs(f, m[1]!, files, aliases);
				if (r) deps.add(r);
			}
		else if (f.endsWith(".py"))
			for (const m of text.matchAll(PY_IMPORT)) {
				const r = resolvePy(f, (m[1] ?? m[2])!, files);
				if (r) deps.add(r);
			}
		else if (f.endsWith(".go") && goModule)
			for (const m of text.matchAll(GO_IMPORT)) {
				const p = m[1]!;
				if (!p.startsWith(`${goModule}/`)) continue;
				for (const g of goDirs.get(p.slice(goModule.length + 1)) ?? []) deps.add(g);
			}
		deps.delete(f);
		if (deps.size) imports[f] = [...deps];
	}
	const importedBy: Record<string, string[]> = {};
	for (const [f, ds] of Object.entries(imports)) for (const d of ds) (importedBy[d] ??= []).push(f);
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
			for (const u of g.importedBy[file] ?? []) {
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
