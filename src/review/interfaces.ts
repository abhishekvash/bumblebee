/**
 * Interface slices (review plan §3.5): each hunter unit gets the names that cross between its files and the rest of
 * the PR (other areas, or PR files outside the reviewed delta), with use sites, so "check the boundary" becomes a
 * list of places to read. No extra conversation, no extra origin: it is part of the unit's prompt.
 *
 *   used elsewhere: names this unit's files export that other PR files import, and where they use them;
 *   used here:      names this unit's files import from other PR files, marked *changed* when the name is on a
 *                   changed line of the exporter's diff.
 *
 * Edges come from the atlas import graph (static imports: TS/JS, Python, Go; approximate: DI, events, URLs and dynamic
 * dispatch are invisible). Names come from the importer's import clause for the target. Each slice is capped at
 * SLICE_CHARS; edges past the cap are listed by file pair so the model can grep them.
 */
import { must } from "../core/must.ts";
import { showFile } from "../git/workspace.ts";
import type { ImportGraph } from "../index/imports.ts";
import { sections } from "./diff-budget.ts";
import type { ReviewPlan } from "./plan.ts";

export const SLICE_CHARS = 8_000;
const USES_PER_NAME = 6;

const stem = (p: string) => {
	const base = (p.split("/").pop() ?? p).replace(/\.(d\.ts|tsx?|jsx?|mjs|py|go)$/, "");
	// an index or package __init__ file is imported by its directory's name
	return base === "index" || base === "__init__" ? (p.split("/").slice(-2, -1)[0] ?? base) : base;
};
const specStem = (spec: string) =>
	(
		spec
			.replace(/\.(js|ts|tsx|jsx|mjs)$/, "")
			.replace(/\/index$/, "")
			.split(/[/.]/)
			.filter(Boolean)
			.pop() ?? ""
	).replace(/^@/, "");

type Imported = { name: string; local: string };

/** The names `importer` imports from `target` (approximate, by the specifier's last segment). */
export function importedNames(importer: string, text: string, target: string): Imported[] {
	const want = stem(target);
	const out: Imported[] = [];
	const add = (name: string, local = name) => {
		const n = name.trim();
		const l = local.trim();
		if (n && !out.some((x) => x.name === n && x.local === l)) out.push({ name: n, local: l });
	};
	if (/\.(ts|tsx|js|jsx|mjs)$/.test(importer)) {
		const re = /\b(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"\n]+)['"]/g;
		for (const m of text.matchAll(re)) {
			const spec = m[4];
			const rawClause = m[3];
			if (!spec || rawClause === undefined || specStem(spec) !== want) continue;
			const clause = rawClause.trim();
			const ns = /\*\s+as\s+(\w+)/.exec(clause);
			if (ns?.[1]) add("*", ns[1]);
			const named = /\{([^}]*)\}/.exec(clause);
			if (named?.[1]) {
				for (const part of named[1].split(",")) {
					const [orig, alias] = part.replace(/^\s*type\s+/, "").split(/\s+as\s+/);
					if (orig?.trim()) add(orig, alias ?? orig);
				}
			}
			const def = /^(\w+)\s*(,|$)/.exec(clause);
			if (def?.[1] && m[1] === "import") add("default", def[1]);
		}
	} else if (importer.endsWith(".py")) {
		for (const m of text.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+\(?([^)\n#]+)\)?/gm)) {
			const mod = m[1];
			const list = m[2];
			if (!mod || !list || specStem(mod) !== want) continue;
			for (const part of list.split(",")) {
				const [orig, alias] = part.trim().split(/\s+as\s+/);
				if (orig && orig !== "*") add(orig, alias ?? orig);
			}
		}
		for (const m of text.matchAll(/^[ \t]*import[ \t]+([.\w]+)(?:[ \t]+as[ \t]+(\w+))?/gm)) {
			const mod = m[1];
			if (mod && specStem(mod) === want) add("*", m[2] ?? mod);
		}
	} else if (importer.endsWith(".go")) {
		const dir = target.split("/").slice(-2, -1)[0] ?? "";
		for (const m of text.matchAll(/^\s*(?:import\s+)?(\w+\s+)?"([^"]+)"/gm)) {
			const spec = m[2];
			if (!spec || spec.split("/").pop() !== dir) continue;
			const pkg = m[1]?.trim() || dir;
			const used = new Set<string>();
			for (const u of text.matchAll(new RegExp(`\\b${pkg}\\.(\\w+)`, "g"))) if (u[1]) used.add(u[1]);
			for (const n of used) add(n, `${pkg}.${n}`);
		}
	}
	return out;
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Lines (1-based) of `text` that use `local`, skipping import lines. */
export function useLines(text: string, local: string): number[] {
	const re = local.includes(".") ? new RegExp(reEscape(local)) : new RegExp(`\\b${reEscape(local)}\\b`);
	const out: number[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length && out.length < USES_PER_NAME; i++) {
		const l = lines[i];
		if (l === undefined) continue;
		if (/^\s*(import|from)\s/.test(l) || /^\s*}\s*from\s/.test(l)) continue;
		if (re.test(l)) out.push(i + 1);
	}
	return out;
}

export type SliceInput = {
	plan: ReviewPlan;
	mirror: string;
	head: string;
	/** All the PR's changed paths (the far side of an edge may be outside the reviewed delta). */
	prPaths: readonly string[];
	/** The reviewed delta's diff (for *changed* marks). */
	deltaDiff: string;
	graph: ImportGraph;
	/** Size cap per slice (default SLICE_CHARS). */
	cap?: number;
};

/** One slice per plan unit index (absent: nothing crosses). `cut` counts slices that hit the cap. */
export async function interfaceSlices(i: SliceInput): Promise<{ slices: Map<number, string>; cut: number }> {
	const areaOf = new Map<string, number>();
	i.plan.areas.forEach((a, k) => {
		if (!a.aux) for (const p of a.paths) areaOf.set(p, k);
	});
	const skip = new Set([...i.plan.skipped, ...i.plan.excluded]);
	const pr = new Set(i.prPaths.filter((p) => !skip.has(p)));
	/** Another side of the boundary: a PR file in another area, or outside the reviewed delta. */
	const across = (from: string, to: string) => pr.has(to) && areaOf.get(to) !== areaOf.get(from);
	const where = (p: string) => {
		const a = areaOf.get(p);
		return a === undefined
			? "outside this review's delta"
			: `area "${must(i.plan.areas[a], `unknown area ${a}`).name}"`;
	};
	const texts = new Map<string, Promise<string>>();
	const text = (p: string) => {
		let t = texts.get(p);
		if (!t) {
			t = showFile(i.mirror, i.head, p)
				.then((x) => x ?? "")
				.catch(() => "");
			texts.set(p, t);
		}
		return t;
	};
	const changedLines = new Map<string, string>();
	for (const s of sections(i.deltaDiff))
		changedLines.set(
			s.path,
			s.text
				.split("\n")
				.filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l))
				.join("\n"),
		);
	const onChangedLine = (file: string, name: string) =>
		name !== "*" && name !== "default" && new RegExp(`\\b${reEscape(name)}\\b`).test(changedLines.get(file) ?? "");

	const slices = new Map<number, string>();
	const cap = i.cap ?? SLICE_CHARS;
	let cut = 0;
	for (const [k, u] of i.plan.units.entries()) {
		if (u.aux) continue;
		const elsewhere: string[] = [];
		const here: string[] = [];
		const pairs: string[] = [];
		for (const f of u.paths) {
			for (const imp of (i.graph.importedBy[f] ?? []).filter((x) => across(f, x)).sort()) {
				const names = importedNames(imp, await text(imp), f);
				if (names.length === 0) {
					pairs.push(`${imp} → ${f}`);
					continue;
				}
				for (const n of names) {
					const lines = useLines(await text(imp), n.local);
					elsewhere.push(`- ${f} \`${n.name}\` → ${imp}${lines.length ? `:${lines.join(",")}` : ""} (${where(imp)})`);
				}
			}
			for (const dep of (i.graph.imports[f] ?? []).filter((x) => across(f, x)).sort()) {
				const names = importedNames(f, await text(f), dep);
				if (names.length === 0) {
					pairs.push(`${f} → ${dep}`);
					continue;
				}
				for (const n of names) {
					const lines = useLines(await text(f), n.local);
					here.push(
						`- ${f}${lines.length ? `:${lines.join(",")}` : ""} uses \`${n.name}\`${onChangedLine(dep, n.name) ? " *changed*" : ""} from ${dep} (${where(dep)})`,
					);
				}
			}
		}
		if (elsewhere.length + here.length + pairs.length === 0) continue;
		// changed interfaces first: they are where callers break
		here.sort((a, b) => Number(b.includes("*changed*")) - Number(a.includes("*changed*")));
		const parts: string[] = [];
		let size = 0;
		let full = true;
		const take = (title: string, rows: string[]) => {
			if (rows.length === 0) return;
			const kept: string[] = [];
			for (const r of rows) {
				if (size + r.length + 1 > cap * 0.78) {
					full = false;
					const m = /^- (\S+?)(?::[\d,]+)? .*?(?:from|→) (\S+)/.exec(r);
					if (m?.[1] && m[2]) pairs.push(`${m[1]} ↔ ${m[2].replace(/:[\d,]+$/, "")}`);
					continue;
				}
				kept.push(r);
				size += r.length + 1;
			}
			if (kept.length) parts.push(title, ...kept);
		};
		take("Used elsewhere (other parts of the PR import these from your files):", elsewhere);
		take("Used here (your files import these from other parts of the PR; *changed* = on a changed line there):", here);
		if (pairs.length) {
			const uniq = [...new Set(pairs)];
			let tail = "";
			let shown = 0;
			for (const p of uniq) {
				if (tail.length + p.length + 2 > cap * 0.14) break;
				tail += `${shown ? ", " : ""}${p}`;
				shown++;
			}
			parts.push(
				`Also crossing (read these files): ${tail}${uniq.length > shown ? `, … (+${uniq.length - shown} more)` : ""}`,
			);
		}
		if (!full) cut++;
		slices.set(k, parts.join("\n"));
	}
	return { slices, cut };
}
