/**
 * Review areas: changed files grouped so each reviewer gets a focused slice, and the stacking nudge for PRs that are
 * really several independent changes. The review plan (review/plan.ts) calls this once per PR.
 *
 *   1. Concerns: changed files connected by imports (the atlas import graph at head) or sharing a directory.
 *   2. Areas: concerns packed first-fit-decreasing into areas of at most `budget` diff characters (the prompt budget).
 *      An oversized concern is split by path order. There is no cap on the count: it grows with the PR.
 * Generated, lock and build files are classified by the caller (`isSkippable`, `generatedByHeader`) and never reach
 * the planner. The split is approximate: links through URLs, event names, task names and DI are invisible to it.
 */
import { must } from "../core/must.ts";
import { git } from "../git/workspace.ts";

export type FileWeight = { path: string; added: number; deleted: number; weight: number; renamedFrom?: string };
export type Area = { name: string; paths: string[]; lines: number; chars: number };
export type Concern = { name: string; paths: string[]; lines: number; chars: number };
export type AreaPlan = {
	areas: Area[];
	concerns: Concern[];
	totalLines: number;
	/** Set when the PR looks like several independent changes; rendered as an advisory note. */
	stackNudge?: string;
};

const SKIP =
	/(^|\/)(node_modules|dist|build|coverage|\.next|vendor|__snapshots__|generated|__generated__)\/|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$|\.(min\.js|map|snap|lock)$/;

/** Generated artifacts by name: OpenAPI specs and generated client types, protobuf output, GraphQL codegen. */
const GENERATED_NAME =
	/(^|\/)(openapi|swagger)\.(json|ya?ml)$|(^|\/)(api-types|schema\.generated|graphql\.generated)\.(ts|d\.ts)$|\.(pb\.go|pb\.ts|g\.dart)$|_pb2(_grpc)?\.pyi?$/;
/** Generated artifacts by header marker (checked on the first lines of the file at head). */
export const GENERATED_HEADER =
	/@generated|auto-?generated|do not (make direct changes|edit)|code generated .* do not edit/i;

/** Changed lines above which a generated, lock, build or excluded file is left out of whole-PR diffs. */
export const HUGE_NON_CODE_LINES = 20_000;

/**
 * Generated, lock, build or excluded files with a huge change (from `--numstat`, cheap): no reviewer reads them, and
 * several of them could push a whole-PR diff past git's output buffer, so whole-PR diffs leave them out.
 */
export function hugeNonCode(weights: readonly FileWeight[], exclude: (p: string) => boolean): string[] {
	return weights
		.filter((w) => w.added + w.deleted > HUGE_NON_CODE_LINES && isSkippable(w.path, exclude))
		.map((w) => w.path);
}

export function isSkippable(path: string, exclude: (p: string) => boolean = () => false): boolean {
	return SKIP.test(path) || GENERATED_NAME.test(path) || exclude(path);
}

/** Changed files whose first lines say they are generated (cheap: only files with many changed lines are read). */
export async function generatedByHeader(
	mirror: string,
	sha: string,
	weights: readonly FileWeight[],
): Promise<Set<string>> {
	const out = new Set<string>();
	for (const w of weights) {
		if (w.added < 200) continue;
		const head = await git(mirror, ["show", `${sha}:${w.path}`]).catch(() => "");
		if (GENERATED_HEADER.test(head.slice(0, 600))) out.add(w.path);
	}
	return out;
}

export async function fileWeights(mirror: string, from: string, to: string): Promise<FileWeight[]> {
	// -z: raw paths (no quoting), and a rename's old and new path as separate fields: "a\td\t\0old\0new\0"
	const out = await git(mirror, ["diff", "--numstat", "-z", "-M", `${from}..${to}`]);
	const parts = out.split("\0");
	const weights: FileWeight[] = [];
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (!rec) continue;
		const [a, d, inline] = rec.split("\t");
		let path = inline ?? "";
		let renamedFrom: string | undefined;
		if (path === "") {
			renamedFrom = parts[++i] ?? undefined; // old path
			path = parts[++i] ?? "";
		}
		if (!path) continue;
		const added = a === "-" ? 0 : Number(a);
		const deleted = d === "-" ? 0 : Number(d);
		weights.push({
			path,
			added,
			deleted,
			weight: Math.round(added + 0.2 * deleted),
			...(renamedFrom && renamedFrom !== path ? { renamedFrom } : {}),
		});
	}
	return weights;
}

const dirOf = (p: string) => p.split("/").slice(0, -1).join("/");

function commonDir(paths: readonly string[]): string {
	const split = paths.map((p) => p.split("/").slice(0, -1));
	const first = split[0];
	if (!first) return "";
	let n = 0;
	while (n < first.length && split.every((s) => s[n] === first[n])) n++;
	return first.slice(0, n).join("/");
}

function nameFor(paths: readonly string[]): string {
	const c = commonDir(paths);
	if (c) return c;
	const tops = [...new Set(paths.map((p) => p.split("/").slice(0, 2).join("/")))];
	return tops.length <= 3 ? tops.join(" + ") : `${tops.slice(0, 3).join(" + ")} + ${tops.length - 3} more`;
}

/**
 * Areas split from one big directory share its name ("src" four times). Give each a readable, unique name: the shared
 * name plus the subdirectories (or files) it holds most lines of, e.g. "src (review, agents)"; a numeric suffix only
 * when that still collides.
 */
function nameUniquely(areas: Area[]): void {
	const count = new Map<string, number>();
	for (const a of areas) count.set(a.name, (count.get(a.name) ?? 0) + 1);
	for (const a of areas) {
		if ((count.get(a.name) ?? 0) < 2) continue;
		const prefix = a.paths.every((p) => p.startsWith(`${a.name}/`)) ? `${a.name}/` : "";
		const segs = new Map<string, number>();
		for (const p of a.paths) {
			const seg = p.slice(prefix.length).split("/")[0] ?? "";
			segs.set(seg, (segs.get(seg) ?? 0) + 1);
		}
		const top = [...segs.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([k]) => k);
		a.name = `${a.name} (${top.slice(0, 2).join(", ")}${top.length > 2 ? `, +${top.length - 2}` : ""})`;
	}
	const seen = new Map<string, number>();
	for (const a of areas) {
		const n = (seen.get(a.name) ?? 0) + 1;
		seen.set(a.name, n);
		if (n > 1) a.name = `${a.name} #${n}`;
	}
}

/** A planned file: its logic lines (display, nudges) and the characters of its diff section (packing). */
export type PlanFile = { path: string; lines: number; size: number };

export function planAreas(
	files: readonly PlanFile[],
	edges: ReadonlyMap<string, readonly string[]>,
	opts: { budget: number; extraGroups?: readonly (readonly string[])[] },
): AreaPlan {
	const budget = Math.max(1, opts.budget);
	const byPath = new Map(files.map((f) => [f.path, f]));
	const totalLines = files.reduce((s, f) => s + f.lines, 0);

	// union-find over import links and shared directories
	const parent = new Map<string, string>(files.map((f) => [f.path, f.path]));
	const find = (x: string): string => {
		let r = x;
		let next = parent.get(r);
		while (next !== undefined && next !== r) {
			r = next;
			next = parent.get(r);
		}
		parent.set(x, r);
		return r;
	};
	const union = (a: string, b: string) => {
		if (!parent.has(a) || !parent.has(b)) return;
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent.set(ra, rb);
	};
	for (const [f, deps] of edges) for (const d of deps) union(f, d);
	for (const group of opts.extraGroups ?? []) {
		const first = group[0];
		if (first) for (const member of group.slice(1)) union(first, member);
	}
	const byDir = new Map<string, string>();
	for (const f of files) {
		const d = dirOf(f.path);
		const prev = byDir.get(d);
		if (prev) union(prev, f.path);
		else byDir.set(d, f.path);
	}
	const groups = new Map<string, PlanFile[]>();
	for (const f of files) {
		const r = find(f.path);
		const g = groups.get(r);
		if (g) g.push(f);
		else groups.set(r, [f]);
	}
	const sum = (xs: readonly PlanFile[], k: "lines" | "size") => xs.reduce((s, f) => s + f[k], 0);
	const concerns: Concern[] = [...groups.values()]
		.map((g) => ({
			name: nameFor(g.map((f) => f.path)),
			paths: g.map((f) => f.path).sort(),
			lines: sum(g, "lines"),
			chars: sum(g, "size"),
		}))
		.sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name));

	// split oversized concerns by path order (directories stay together); then first-fit-decreasing pack into areas.
	// A single file over the budget becomes an area of its own, which the plan cuts into parts.
	const pieces: Concern[] = [];
	for (const c of concerns) {
		if (c.chars <= budget) {
			pieces.push(c);
			continue;
		}
		let cur: PlanFile[] = [];
		let curSize = 0;
		const flush = () => {
			if (cur.length)
				pieces.push({
					name: nameFor(cur.map((f) => f.path)),
					paths: cur.map((f) => f.path),
					lines: sum(cur, "lines"),
					chars: curSize,
				});
			cur = [];
			curSize = 0;
		};
		for (const p of c.paths) {
			const w = must(byPath.get(p), `missing planned file ${p}`);
			if (cur.length && curSize + w.size > budget) flush();
			cur.push(w);
			curSize += w.size;
		}
		flush();
	}
	const areas: Area[] = [];
	for (const p of pieces.sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name))) {
		const fit = areas.find((a) => a.chars + p.chars <= budget);
		if (fit) {
			fit.paths.push(...p.paths);
			fit.lines += p.lines;
			fit.chars += p.chars;
			fit.name = nameFor(fit.paths);
		} else areas.push({ name: p.name, paths: [...p.paths], lines: p.lines, chars: p.chars });
	}
	for (const a of areas) a.paths.sort();

	nameUniquely(areas);

	// several substantial, independent concerns → suggest stacking (advisory only)
	const big = concerns.filter((c) => c.lines >= 300).sort((a, b) => b.lines - a.lines);
	const stackNudge =
		big.length >= 3 && totalLines >= 2000
			? `This PR changes ${big.length} independent areas (${big
					.slice(0, 6)
					.map((c) => `\`${c.name}\` ~${c.lines} lines`)
					.join(
						", ",
					)}${big.length > 6 ? ", …" : ""}). Splitting it along these, for example as stacked PRs, would make human and AI reviews more focused.`
			: undefined;
	return { areas, concerns, totalLines, ...(stackNudge ? { stackNudge } : {}) };
}
