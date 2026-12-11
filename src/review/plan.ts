/**
 * The review plan (round 4): the PR is split ONCE, in `prepare`, into prompt-sized units that every code-reading stage
 * shares (the hunter reads one unit per conversation; design and LLM checks pack several units' filtered sections).
 * Coverage is one question: did every unit get read by every stage that should read it?
 *
 *   universe  = the delta's changed paths (plus paths no reviewer read last time, carried from the merge base)
 *             = code ∪ skipped (generated, lock, build) ∪ excluded (repo `exclude`), disjoint
 *   areas     = code paths grouped by concern and packed to `budget` diff characters (review/areas.ts)
 *   units     = each area's diff cut by `splitDiff(budget)`: an area, or one part of an area holding a huge file
 *
 * A path in no unit is a planning bug: `buildPlan` throws, so the review fails loudly instead of claiming coverage.
 * Unit text is never stored; `unitDiff` recomputes it from the stored plan (same SHAs, paths and budget).
 */
import { createHash } from "node:crypto";
import { PIPELINE_DEFAULTS } from "../config/constants.ts";
import type { PipelineConfig } from "../config/env.ts";
import { type CheckDef, matchesAny } from "../config/repo-config.ts";
import { BINARY_FILE } from "../core/files.ts";
import { must } from "../core/must.ts";
import { prDiff } from "../git/workspace.ts";
import type { ImportGraph } from "../index/imports.ts";
import { type FileWeight, fileWeights, generatedByHeader, isSkippable, type PlanFile, planAreas } from "./areas.ts";
import { newRanges, sections, splitDiff, unquote } from "./diff-budget.ts";

export const PLAN_VERSION = 1;
/** The consolidator's prompt budget (rendered findings); the cost model uses it too. */
export const CONSOLIDATE_CHARS = 600_000;

export type PlanSettings = { budget: number; maxUnits: number; nudgeUnits: number };
export function planSettings(cfg?: Pick<PipelineConfig, "planChars" | "maxUnits" | "nudgeUnits">): PlanSettings {
	const maxUnits = cfg?.maxUnits ?? PIPELINE_DEFAULTS.maxUnits;
	const nudge = cfg?.nudgeUnits ?? PIPELINE_DEFAULTS.nudgeUnits;
	return {
		budget: cfg?.planChars ?? PIPELINE_DEFAULTS.planChars,
		maxUnits,
		nudgeUnits: maxUnits > 0 && nudge > maxUnits ? maxUnits : nudge,
	};
}

/** Files the design reviewer reads. */
export const isSource = (f: string) => /\.(ts|tsx|js|jsx|mjs|py|go)$/.test(f);

export type PlanArea = {
	name: string;
	/** New paths. */
	paths: string[];
	/** new path → old path, for every rename in the area: every plan diff passes both, so a move stays a rename. */
	renamedFrom: Record<string, string>;
	/** Diff base: the delta's start, or the merge base for carried (previously unread) paths. */
	from: string;
	lines: number;
	chars: number;
	/** Generated/lock files, read only by LLM checks aimed at them. */
	aux?: true;
	/** Paths no reviewer read in the last review, read whole this time. */
	carried?: true;
};
export type PlanUnit = {
	area: number;
	/** 0-based part of the area; `of` parts in all. */
	part: number;
	of: number;
	paths: string[];
	chars: number;
	source: boolean;
	aux?: true;
};
export type SizeClass = "normal" | "large" | "tooLarge";
export type Estimate = { opus: number; minutes: number; low: number; high: number; usd: number };
export type ReviewPlan = {
	version: typeof PLAN_VERSION;
	/** SHA-256 digest of unit paths and diff bases: included in CarryScope so carried unitReads never drift. */
	digest: string;
	budget: number;
	areas: PlanArea[];
	units: PlanUnit[];
	/** Generated, lock and build files: not AI-reviewed, on purpose. */
	skipped: string[];
	/** Repo `exclude`: never read or reported on. */
	excluded: string[];
	carried: string[];
	totalLines: number;
	totalChars: number;
	estimate: Estimate;
	size: SizeClass;
	maxUnits: number;
	nudgeUnits: number;
	graph: "built" | "unavailable" | "not needed";
	/** Huge generated/lock/excluded files left out of whole-PR diffs (they are in no code unit). */
	bigNonCode: string[];
	stackNudge?: string;
	/** Above the ceiling: what makes the PR big (top directories by diff size) and the share that is deletions. */
	top?: { dir: string; chars: number; share: number; units: number }[];
	deletedShare?: number;
};

/** The plan's code files a reviewer reads (binary files aside): what the time and cost of a review grow with. */
export function readableFiles(units: readonly { paths: readonly string[]; aux?: true }[]): number {
	return new Set(units.flatMap((u) => (u.aux ? [] : u.paths.filter((p) => !BINARY_FILE.test(p))))).size;
}

/**
 * Time estimate of a review of `units` units holding `files` readable files, on `slots` concurrent slots.
 * All LLM stages run on subscriptions, so `usd` is always 0.
 */
export function estimate(units: number, files: number, slots = 2): Estimate {
	if (units <= 0) return { opus: 0, minutes: 0, low: 0, high: 0, usd: 0 };
	const { steps, opus } = estimateParts(units, files, slots);
	const minutes = steps[1] + steps[2] + steps[3];
	return {
		opus,
		minutes: Math.round(minutes),
		low: Math.max(1, Math.round(minutes * 0.7)),
		high: Math.max(1, Math.round(minutes * 1.5)),
		usd: 0,
	};
}

/** Minutes per funnel step (1 find, 2 verify, 3 consolidate) of `estimate`: the prior of the live ETA. */
export function estimateSteps(units: number, files: number, slots = 2): Record<1 | 2 | 3, number> {
	return units <= 0 ? { 1: 0, 2: 0, 3: 0 } : estimateParts(units, files, slots).steps;
}

function estimateParts(units: number, files: number, slots: number) {
	const per = PIPELINE_DEFAULTS.huntBatchFiles;
	const batches = Math.max(units, Math.ceil(files / per));
	const claims = Math.ceil(files * 0.6);
	const chunks = Math.ceil(claims / 8);
	const stage1 = Math.max(2 + 0.25 * Math.min(files, per), (batches * 2 + 0.25 * files) / Math.max(1, slots));
	const steps = {
		1: stage1,
		2: Math.max(1, (claims / 10) * (2 / Math.max(1, slots))),
		3: claims * 1000 > CONSOLIDATE_CHARS ? 5 : 1,
	};
	return { steps, opus: batches + chunks + 1 };
}

/** Diff of one area: its paths and the old paths of its renames, so a moved file is a small rename section. */
const areaDiffCache = new Map<string, Promise<string>>();
function areaDiff(mirror: string, head: string, area: PlanArea): Promise<string> {
	const paths = [...area.paths, ...Object.values(area.renamedFrom)];
	const key = [mirror, area.from, head, ...paths].join("\0");
	let p = areaDiffCache.get(key);
	if (!p) {
		p = prDiff(mirror, area.from, head, paths);
		areaDiffCache.set(key, p);
		void p.catch(() => areaDiffCache.delete(key));
		while (areaDiffCache.size > 8) {
			const oldest = areaDiffCache.keys().next().value;
			if (oldest === undefined) break;
			areaDiffCache.delete(oldest);
		}
	}
	return p;
}

/** Map a section's parsed path onto the area's paths (a rename's old path means its new path); undefined = not ours. */
function ownPath(area: PlanArea, path: string): string | undefined {
	if (area.paths.includes(path)) return path;
	return Object.entries(area.renamedFrom).find(([, old]) => old === path)?.[0];
}

/**
 * The area paths a diff section covers, decided from the area's known paths rather than by parsing alone:
 *   - its parsed path (a rename's old path means its new path);
 *   - both sides of a rename git paired in this (pathspec-limited) diff but not in the whole-range inventory: past
 *     `diff.renameLimit`, a moved-and-edited file is `D old` + `A new` in the inventory but `R old → new` here;
 *   - for a header-only section (binary, mode-only, empty file, pure rename) the `diff --git` header matched against
 *     the known paths, since a path containing " b/" makes the header ambiguous to a regex.
 */
export function sectionPaths(area: PlanArea, sec: { path: string; text: string }): string[] {
	const out = new Set<string>();
	const add = (p: string | undefined) => {
		const own = p === undefined ? undefined : ownPath(area, p);
		if (own) out.add(own);
	};
	add(sec.path);
	const header = sec.text.slice(0, Math.max(0, sec.text.search(/^(@@ |--- |Binary files )/m)) || sec.text.length);
	for (const m of header.matchAll(/^rename (?:from|to) (.+)$/gm)) if (m[1]) add(unquote(m[1]));
	if (out.size === 0) {
		const first = sec.text.split("\n", 1)[0] ?? "";
		const known = [...area.paths, ...Object.values(area.renamedFrom)];
		const exact = known.filter((q) => first === `diff --git a/${q} b/${q}`);
		// a pure rename's header names both paths: old after "a/", new after " b/"
		const loose = known.filter((q) => first.startsWith(`diff --git a/${q} b/`) || first.endsWith(` b/${q}`));
		for (const q of exact.length ? exact : loose) add(q);
	}
	return [...out];
}

export type PlanInput = {
	mirror: string;
	mergeBase: string;
	/** Start of the reviewed range (the merge base, or the last reviewed head for an incremental review). */
	from: string;
	head: string;
	deltaPaths: readonly string[];
	/** Paths no reviewer read last time (∩ the PR's paths), diffed from the merge base. */
	carried: readonly string[];
	exclude: readonly string[];
	checks: readonly CheckDef[];
	/** Characters of the whole PR diff: the import graph is built only for a PR bigger than one unit. */
	wholeDiffChars: number;
	/** Huge generated/lock/excluded files (areas.ts hugeNonCode), left out of whole-PR diffs. */
	bigNonCode?: readonly string[];
	/** Optional precomputed `fileWeights(mirror, from, head)` to avoid running git diff --numstat twice. */
	precomputedWeights?: readonly FileWeight[];
	/** Optional precomputed `prDiff(mirror, from, head, [], bigNonCode)` to avoid running git diff twice. */
	precomputedDeltaDiff?: string;
	graph: () => Promise<ImportGraph | undefined>;
	/**
	 * Optional semantic grouping callback for multi-unit PRs (`wholeDiffChars > budget`): given the initial delta
	 * concerns, returns extra path groups to union before packing. Fails open if omitted or throws.
	 */
	semanticGroup?: (
		concerns: readonly { name: string; paths: string[]; lines: number; chars: number }[],
	) => Promise<readonly (readonly string[])[]>;
	settings?: PlanSettings;
};

export async function buildPlan(i: PlanInput): Promise<ReviewPlan> {
	const settings = i.settings ?? planSettings();
	const budget = settings.budget;
	// a carried path wins over the delta: it is read whole from the merge base even when this push touched it again,
	// or its earlier (never read) changes would be lost
	const carried = [...new Set(i.carried)];
	const carriedSet = new Set(carried);
	const delta = [...new Set(i.deltaPaths)].filter((p) => !carriedSet.has(p));
	const deltaSet = new Set(delta);
	const universe = [...delta, ...carried];

	// weights and sizes: a failure throws (prepare fails closed), never an empty plan
	const weightOf = new Map<string, FileWeight>();
	const deltaWeights = i.precomputedWeights ?? (await fileWeights(i.mirror, i.from, i.head));
	for (const w of deltaWeights) if (deltaSet.has(w.path)) weightOf.set(w.path, w);
	if (carried.length)
		for (const w of await fileWeights(i.mirror, i.mergeBase, i.head))
			if (carriedSet.has(w.path)) weightOf.set(w.path, w);
	const generated = await generatedByHeader(i.mirror, i.head, [...weightOf.values()]);

	const excluded = universe.filter((p) => matchesAny(p, i.exclude));
	const excludedSet = new Set(excluded);
	const skipped = universe.filter((p) => !excludedSet.has(p) && (isSkippable(p) || generated.has(p)));
	const skippedSet = new Set(skipped);
	const code = universe.filter((p) => !excludedSet.has(p) && !skippedSet.has(p));

	const sizeOf = new Map<string, number>();
	const addSizes = (diff: string, keep: ReadonlySet<string>) => {
		const oldToNew = new Map<string, string>();
		for (const p of keep) {
			const old = weightOf.get(p)?.renamedFrom;
			if (old) oldToNew.set(old, p);
		}
		for (const sec of sections(diff)) {
			const p = keep.has(sec.path) ? sec.path : oldToNew.get(sec.path);
			if (p) sizeOf.set(p, (sizeOf.get(p) ?? 0) + sec.text.length);
		}
	};
	// aux candidates first: a huge skipped file is left out of the size diff unless an aux check reads it
	const aux = new Set<string>();
	const llmChecks = i.checks.filter((c) => c.llm && !c.invalid && !(c.rule && !c.ruleYaml));
	const reviewable = delta.filter((p) => !excludedSet.has(p));
	for (const c of llmChecks) {
		const matching = reviewable.filter((p) => matchesAny(p, c.paths));
		if (matching.length && matching.every((p) => skippedSet.has(p))) for (const p of matching) aux.add(p);
	}
	const bigNonCode = (i.bigNonCode ?? []).filter((p) => !aux.has(p) && (skippedSet.has(p) || excludedSet.has(p)));
	const deltaDiff =
		i.precomputedDeltaDiff !== undefined && bigNonCode.length === (i.bigNonCode?.length ?? 0)
			? i.precomputedDeltaDiff
			: await prDiff(i.mirror, i.from, i.head, [], bigNonCode);
	addSizes(deltaDiff, deltaSet);
	if (carried.length) {
		const olds = carried.map((p) => weightOf.get(p)?.renamedFrom).filter((x): x is string => !!x);
		addSizes(await prDiff(i.mirror, i.mergeBase, i.head, [...carried, ...olds]), carriedSet);
	}
	const DEFAULT_SIZE = 1000;
	const fileOf = (p: string): PlanFile => ({
		path: p,
		lines: Math.max(1, weightOf.get(p)?.weight ?? 1),
		size: sizeOf.get(p) ?? DEFAULT_SIZE,
	});

	// the import graph links concerns (and feeds the hunters' interface slices): only for a PR bigger than one unit
	let graph: ReviewPlan["graph"] = "not needed";
	const edges = new Map<string, string[]>();
	if (i.wholeDiffChars > budget) {
		const g = await i.graph().catch(() => undefined);
		graph = g ? "built" : "unavailable";
		const codeSet = new Set(code);
		for (const [f, deps] of Object.entries(g?.imports ?? {}))
			if (codeSet.has(f))
				edges.set(
					f,
					deps.filter((d) => codeSet.has(d)),
				);
	}

	const renamesOf = (paths: readonly string[]) =>
		Object.fromEntries(
			paths.map((p) => [p, weightOf.get(p)?.renamedFrom]).filter((e): e is [string, string] => !!e[1]),
		);
	const areas: PlanArea[] = [];
	const deltaFiles = code.filter((p) => deltaSet.has(p)).map(fileOf);
	let deltaPlan = planAreas(deltaFiles, edges, { budget });
	// Optional semantic grouping for multi-unit PRs (links concerns connected by routes/events/topics, not just imports).
	if (i.semanticGroup && i.wholeDiffChars > budget && deltaPlan.concerns.length > 1 && deltaPlan.areas.length > 1) {
		const extraGroups = await i.semanticGroup(deltaPlan.concerns).catch(() => undefined);
		if (extraGroups && extraGroups.length > 0) {
			deltaPlan = planAreas(deltaFiles, edges, { budget, extraGroups });
		}
	}
	for (const a of deltaPlan.areas) areas.push({ ...a, renamedFrom: renamesOf(a.paths), from: i.from });
	const carriedPlan = planAreas(code.filter((p) => carriedSet.has(p)).map(fileOf), edges, { budget });
	for (const a of carriedPlan.areas)
		areas.push({
			...a,
			name: `unread before: ${a.name}`,
			renamedFrom: renamesOf(a.paths),
			from: i.mergeBase,
			carried: true,
		});

	// aux areas: skipped files, only for an LLM check whose matching files in this PR are ALL skipped (one aimed at
	// lockfiles or generated files); a broad check doesn't read them, like every other reviewer
	if (aux.size) {
		const auxPlan = planAreas([...aux].sort().map(fileOf), new Map(), { budget });
		for (const a of auxPlan.areas)
			areas.push({ ...a, name: `generated/lock: ${a.name}`, renamedFrom: renamesOf(a.paths), from: i.from, aux: true });
	}

	// units: each area's diff cut to the budget; every section must belong to its area
	const units: PlanUnit[] = [];
	for (const [ai, area] of areas.entries()) {
		const parts = splitDiff(await areaDiff(i.mirror, i.head, area), budget);
		for (const [k, part] of parts.entries()) {
			const paths: string[] = [];
			for (const sec of sections(part.text)) {
				const own = sectionPaths(area, sec);
				if (own.length === 0)
					throw new Error(`review plan: a diff section of area "${area.name}" has an unexpected path: ${sec.path}`);
				for (const o of own) if (!paths.includes(o)) paths.push(o);
			}
			if (paths.length === 0 && parts.length === 1 && part.text.trim() === "") continue; // nothing to read
			units.push({
				area: ai,
				part: k,
				of: parts.length,
				paths,
				chars: part.text.length,
				source: !area.aux && paths.some(isSource),
				...(area.aux ? { aux: true as const } : {}),
			});
		}
	}

	// the invariant: the three classes partition the universe, and every code path is in a unit
	if (code.length + skipped.length + excluded.length !== universe.length)
		throw new Error("review plan: the file classes don't partition the changed files");
	const inUnit = new Set(units.filter((u) => !u.aux).flatMap((u) => u.paths));
	const missing = code.filter((p) => !inUnit.has(p));
	if (missing.length)
		throw new Error(
			`review plan: ${missing.length} changed file(s) are in no review unit: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", …" : ""}`,
		);

	const n = units.length;
	const size: SizeClass =
		settings.maxUnits > 0 && n > settings.maxUnits
			? "tooLarge"
			: settings.nudgeUnits > 0 && n > settings.nudgeUnits
				? "large"
				: "normal";
	const totalChars = units.reduce((s, u) => s + u.chars, 0);
	const digest = createHash("sha256")
		.update(
			JSON.stringify(
				units.map((u) => ({
					area: u.area,
					part: u.part,
					from: areas[u.area]?.from ?? "",
					paths: u.paths,
					aux: !!u.aux,
				})),
			),
		)
		.digest("hex")
		.slice(0, 16);
	const plan: ReviewPlan = {
		version: PLAN_VERSION,
		digest,
		budget,
		areas,
		units,
		skipped,
		excluded,
		carried,
		totalLines: code.reduce((s, p) => s + fileOf(p).lines, 0),
		totalChars,
		estimate: estimate(n, readableFiles(units)),
		size,
		maxUnits: settings.maxUnits,
		nudgeUnits: settings.nudgeUnits,
		graph,
		bigNonCode,
		...(deltaPlan.stackNudge ? { stackNudge: deltaPlan.stackNudge } : {}),
	};
	if (size === "tooLarge") {
		plan.top = topDirs(
			code.map((p) => [p, fileOf(p).size] as const),
			n,
		);
		const added = code.reduce((s, p) => s + (weightOf.get(p)?.added ?? 0), 0);
		const deleted = code.reduce((s, p) => s + (weightOf.get(p)?.deleted ?? 0), 0);
		plan.deletedShare = added + deleted > 0 ? deleted / (added + deleted) : 0;
	}
	return plan;
}

/**
 * What makes a PR big: the deepest directories that each hold at least 10% of the diff (a parent is shown only when
 * none of its subdirectories does), top 5 by size; with no such directory, the biggest top-level entries.
 */
export function topDirs(files: readonly (readonly [string, number])[], units: number): NonNullable<ReviewPlan["top"]> {
	const total = files.reduce((s, [, c]) => s + c, 0) || 1;
	const byDir = new Map<string, number>();
	for (const [p, c] of files) {
		const segs = p.split("/");
		for (let k = 1; k < segs.length; k++) {
			const d = `${segs.slice(0, k).join("/")}/`;
			byDir.set(d, (byDir.get(d) ?? 0) + c);
		}
	}
	const big = [...byDir.entries()].filter(([, c]) => c / total >= 0.1);
	let picked = big.filter(([d]) => !big.some(([e]) => e !== d && e.startsWith(d)));
	if (picked.length === 0) {
		const top = new Map<string, number>();
		for (const [p, c] of files) {
			const k = p.includes("/") ? `${p.split("/")[0]}/` : p;
			top.set(k, (top.get(k) ?? 0) + c);
		}
		picked = [...top.entries()];
	}
	return picked
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 5)
		.map(([dir, chars]) => ({
			dir,
			chars,
			share: chars / total,
			units: Math.max(1, Math.round((chars / total) * units)),
		}));
}

/** The text a stage reads for unit `u`: recomputed from the stored plan; `keep` filters its file sections. */
export async function unitDiff(
	p: { mirror: string; headSha: string; plan: ReviewPlan },
	u: PlanUnit,
	keep?: (path: string) => boolean,
): Promise<{ text: string; paths: string[]; ranges: Record<string, [number, number][]> }> {
	const area = p.plan.areas[u.area];
	if (!area) throw new Error(`review plan: unit of unknown area ${u.area}`);
	const parts = splitDiff(await areaDiff(p.mirror, p.headSha, area), p.plan.budget);
	const part = parts[u.part];
	if (!part) throw new Error(`review plan: area "${area.name}" has no part ${u.part + 1}`);
	const secs = sections(part.text)
		.map((s) => ({ ...s, own: sectionPaths(area, s)[0] ?? s.path }))
		.filter((s) => !keep || keep(s.own));
	const ranges: Record<string, [number, number][]> = {};
	for (const s of secs) ranges[s.own] = [...(ranges[s.own] ?? []), ...newRanges(s.text)];
	return {
		text: keep ? secs.map((s) => s.text).join("") : part.text,
		paths: [...new Set(secs.map((s) => s.own))],
		ranges,
	};
}

/** The unit a line of `path` belongs to: the one whose hunks show it, else the first unit holding the file. */
export async function homeUnit(
	p: { mirror: string; headSha: string; plan: ReviewPlan },
	candidates: readonly number[],
	path: string,
	line: number,
): Promise<number | undefined> {
	const holding = candidates.filter((k) => must(p.plan.units[k], `unknown unit ${k}`).paths.includes(path));
	if (holding.length <= 1) return holding[0];
	for (const k of holding) {
		const d = await unitDiff(p, must(p.plan.units[k], `unknown unit ${k}`), (f) => f === path);
		if (d.ranges[path]?.some(([a, b]) => line >= a && line <= b)) return k;
	}
	return holding[0];
}

/** Units in plan order that `stage` reads (a dispatch helper; coverage uses the same sets). */
export const codeUnits = (plan: ReviewPlan) => plan.units.flatMap((u, k) => (u.aux ? [] : [k]));

/** Several units' filtered sections packed for one conversation (design, LLM checks). */
export type Packed = {
	units: number[];
	names: string[];
	paths: string[];
	text: string;
	ranges: Record<string, [number, number][]>;
};

/**
 * Pack consecutive units' `keep`-filtered sections into jobs of at most `budget` characters. A unit's sections are
 * never split (a unit is the coverage atom); a unit whose filtered text alone exceeds the budget is a job of its own.
 */
export async function packUnits(
	p: { mirror: string; headSha: string; plan: ReviewPlan },
	indices: readonly number[],
	keep: (path: string) => boolean,
	budget = p.plan.budget,
): Promise<Packed[]> {
	const jobs: Packed[] = [];
	for (const k of indices) {
		const u = must(p.plan.units[k], `unknown unit ${k}`);
		const d = await unitDiff(p, u, keep);
		if (!d.text) continue;
		const area = must(p.plan.areas[u.area], `unknown area ${u.area}`);
		const name = u.of > 1 ? `${area.name} (part ${u.part + 1} of ${u.of})` : area.name;
		const cur = jobs.at(-1);
		if (cur && cur.text.length + d.text.length <= budget) {
			cur.units.push(k);
			cur.names.push(name);
			for (const f of d.paths) if (!cur.paths.includes(f)) cur.paths.push(f);
			for (const [f, r] of Object.entries(d.ranges)) cur.ranges[f] = [...(cur.ranges[f] ?? []), ...r];
			cur.text += d.text;
		} else jobs.push({ units: [k], names: [name], paths: [...d.paths], text: d.text, ranges: { ...d.ranges } });
	}
	return jobs;
}
