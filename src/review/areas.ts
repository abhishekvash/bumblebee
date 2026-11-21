/**
 * Big-PR handling: split the changed files into review areas so each Opus hunter gets a focused slice instead of one
 * diluted pass over the whole PR, and detect when a PR is really several independent changes (the stacking nudge).
 *
 *   1. Weigh each changed file by "logic lines": added + 0.2 × deleted (deleting code is cheap to review). Generated
 *      files, lockfiles, snapshots and build output are skipped (listed, not reviewed by the hunter).
 *   2. Concerns: changed files connected by imports (the atlas import graph at base, plus the changed files' own
 *      imports at head, so new files connect too), and files in the same directory, form one concern.
 *   3. Areas: concerns packed into slices of ~`maxLines` (default 1500, BB_AREA_LINES); an oversized concern is split
 *      by path. At most `maxAreas` (default 8, BB_MAX_AREAS); the per-area budget grows instead of the count.
 * The split is approximate: links through URLs, event names, task names and DI are invisible to an import graph.
 */
import { git } from "../git/workspace.ts";

export type FileWeight = { path: string; added: number; deleted: number; weight: number };
export type Area = { name: string; paths: string[]; lines: number };
export type Concern = { name: string; paths: string[]; lines: number };
export type AreaPlan = {
	areas: Area[];
	concerns: Concern[];
	skipped: string[];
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
		const rec = parts[i]!;
		if (!rec) continue;
		const [a, d, inline] = rec.split("\t");
		let path = inline ?? "";
		if (path === "") {
			i++; // old path
			path = parts[++i] ?? "";
		}
		if (!path) continue;
		const added = a === "-" ? 0 : Number(a);
		const deleted = d === "-" ? 0 : Number(d);
		weights.push({ path, added, deleted, weight: Math.round(added + 0.2 * deleted) });
	}
	return weights;
}

const dirOf = (p: string) => p.split("/").slice(0, -1).join("/");

function commonDir(paths: readonly string[]): string {
	if (paths.length === 0) return "";
	const split = paths.map((p) => p.split("/").slice(0, -1));
	const first = split[0]!;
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
			const seg = p.slice(prefix.length).split("/")[0]!;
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

export function planAreas(
	weights: readonly FileWeight[],
	edges: ReadonlyMap<string, readonly string[]>,
	opts: { maxLines?: number; maxAreas?: number; exclude?: (p: string) => boolean } = {},
): AreaPlan {
	const maxAreas = opts.maxAreas ?? Number(process.env.BB_MAX_AREAS ?? 8);
	const skipped = weights.filter((w) => isSkippable(w.path, opts.exclude)).map((w) => w.path);
	// zero-weight paths (pure renames, mode changes, tiny deletions) still get reviewed: cost 1 line, for packing only
	const files = weights
		.filter((w) => !isSkippable(w.path, opts.exclude))
		.map((w) => (w.weight > 0 ? w : { ...w, weight: 1 }));
	const totalLines = files.reduce((s, f) => s + f.weight, 0);
	const maxLines = Math.max(
		opts.maxLines ?? Number(process.env.BB_AREA_LINES ?? 1500),
		Math.ceil(totalLines / Math.max(1, maxAreas)),
	);

	// union-find over import links and shared directories
	const parent = new Map<string, string>(files.map((f) => [f.path, f.path]));
	const find = (x: string): string => {
		let r = x;
		while (parent.get(r) !== r) r = parent.get(r)!;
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
	const byDir = new Map<string, string>();
	for (const f of files) {
		const d = dirOf(f.path);
		const prev = byDir.get(d);
		if (prev) union(prev, f.path);
		else byDir.set(d, f.path);
	}
	const groups = new Map<string, FileWeight[]>();
	for (const f of files) {
		const r = find(f.path);
		groups.set(r, [...(groups.get(r) ?? []), f]);
	}
	const concerns: Concern[] = [...groups.values()]
		.map((g) => ({
			name: nameFor(g.map((f) => f.path)),
			paths: g.map((f) => f.path).sort(),
			lines: g.reduce((s, f) => s + f.weight, 0),
		}))
		.sort((a, b) => b.lines - a.lines);

	// split oversized concerns by path; then first-fit-decreasing pack into areas
	const pieces: Concern[] = [];
	for (const c of concerns) {
		if (c.lines <= maxLines) {
			pieces.push(c);
			continue;
		}
		let cur: FileWeight[] = [];
		const ws = c.paths.map((p) => files.find((f) => f.path === p)!);
		const flush = () => {
			if (cur.length)
				pieces.push({
					name: nameFor(cur.map((f) => f.path)),
					paths: cur.map((f) => f.path),
					lines: cur.reduce((s, f) => s + f.weight, 0),
				});
			cur = [];
		};
		for (const w of ws) {
			if (cur.length && cur.reduce((s, f) => s + f.weight, 0) + w.weight > maxLines) flush();
			cur.push(w);
		}
		flush();
	}
	const areas: Area[] = [];
	const cap = Math.max(1, maxAreas);
	for (const p of pieces.sort((a, b) => b.lines - a.lines)) {
		// at the area cap, the smallest area grows instead of the count
		const fit =
			areas.find((a) => a.lines + p.lines <= maxLines) ??
			(areas.length >= cap ? areas.reduce((m, a) => (a.lines < m.lines ? a : m)) : undefined);
		if (fit) {
			fit.paths.push(...p.paths);
			fit.lines += p.lines;
			fit.name = nameFor(fit.paths);
		} else areas.push({ name: p.name, paths: [...p.paths], lines: p.lines });
	}

	nameUniquely(areas);

	// several substantial, independent concerns → suggest stacking (advisory only)
	const big = concerns.filter((c) => c.lines >= 300);
	const stackNudge =
		big.length >= 3 && totalLines >= 2000
			? `This PR changes ${big.length} independent areas (${big
					.slice(0, 6)
					.map((c) => `\`${c.name}\` ~${c.lines} lines`)
					.join(
						", ",
					)}${big.length > 6 ? ", …" : ""}). Splitting it along these, for example as stacked PRs, would make human and AI reviews more focused.`
			: undefined;
	return { areas, concerns, skipped, totalLines, ...(stackNudge ? { stackNudge } : {}) };
}
