/**
 * Coverage (review plan §3.3): did every unit get read by every stage that should read it?
 *
 * All Stage-1 reviewers (`precision`, `hunt`), `design`, and LLM focused checks read the same plan units, so
 * coverage is computed uniformly from per-unit `UnitReads`.
 */
import { must } from "../core/must.ts";
import { isSource, type ReviewPlan } from "./plan.ts";

/**
 * Per unit: read, or why not. `unread` (a unit read in batches, some of which failed) names the paths that weren't
 * read; without it, none of the unit's paths were.
 */
export type UnitReads = Record<number, { done: true } | { failed: string; unread?: readonly string[] }>;
/** Whether a stage should have read anything: only a stage that ran (or failed to start) expects units. */
export type StageState = { kind: "ran" } | { kind: "off" | "skipped" | "failed"; why: string };
export type CoverageGap = { stage: string; units: number[]; paths: string[]; reason: string };
export type Coverage = {
	gaps: CoverageGap[];
	/** Code paths no Stage-1 AI reviewer read: the next incremental review reads them whole. */
	unread: string[];
	/** Per origin (`ai:precision`, `ai:hunt`, `check:<name>`): the paths it re-read this run ("possibly fixed" needs it). */
	reread: Record<string, string[]>;
};

export type CoverageInput = {
	plan: ReviewPlan;
	/** AI review on for this PR (config, author, command). */
	aiOn: boolean;
	/** Above the size ceiling and not forced: no per-unit stage ran, on purpose. */
	refused: boolean;
	precision?: { state: StageState; reads?: UnitReads };
	hunt: { state: StageState; reads?: UnitReads };
	design: { state: StageState; reads?: UnitReads };
	/** LLM checks: the units each one read (its expected set is the keys), and for a rule check the files ast-grep scanned. */
	checks: { name: string; reads: UnitReads; scanned?: string[]; files?: string[] }[];
};

/**
 * The one coverage check: for every stage that should have read something, the expected units it didn't read,
 * grouped by reason. Stages that were off or skipped on purpose (AI off, triage skip, no source, no hits, too
 * large) expect nothing.
 */
export function planCoverage(i: CoverageInput): Coverage {
	const plan = i.plan;
	const codeUnits = plan.units.flatMap((u, k) => (u.aux ? [] : [k]));
	const codePaths = [...new Set(plan.areas.filter((a) => !a.aux).flatMap((a) => a.paths))];
	const out: Coverage = { gaps: [], unread: [], reread: {} };
	// AI off: nothing of this review is expected, but files an earlier AI review didn't read stay owed
	if (!i.aiOn) return { ...out, unread: [...plan.carried] };
	if (i.refused) return { ...out, unread: codePaths };

	const unitGaps = (
		stage: string,
		expected: readonly number[],
		state: StageState,
		reads: UnitReads | undefined,
		/** The files this stage reads in a unit (design: source; a check: its matching files). */
		reads1: (path: string) => boolean = () => true,
	) => {
		if (state.kind === "off" || state.kind === "skipped") return;
		const byReason = new Map<string, number[]>();
		for (const k of expected) {
			const r = state.kind === "failed" ? { failed: state.why } : reads?.[k];
			if (r && "done" in r) continue;
			const why = r && "failed" in r ? r.failed : "not read";
			byReason.set(why, [...(byReason.get(why) ?? []), k]);
		}
		const unreadOf = (k: number) => {
			const r = reads?.[k];
			const unit = must(plan.units[k], `unknown unit ${k}`).paths;
			return r && "unread" in r && r.unread && state.kind !== "failed"
				? unit.filter((p) => r.unread?.includes(p))
				: unit;
		};
		for (const [reason, units] of byReason)
			out.gaps.push({
				stage,
				units,
				paths: [...new Set(units.flatMap((k) => unreadOf(k).filter(reads1)))],
				reason,
			});
	};
	/** A path counts as read by a stage only when every unit holding it (among `units`) was read. */
	const readPaths = (units: readonly number[], reads: UnitReads | undefined) => {
		const ok = new Map<string, boolean>();
		for (const k of units) {
			const r = reads?.[k];
			for (const p of must(plan.units[k], `unknown unit ${k}`).paths) {
				// a unit read in batches: a path counts as read when its own batch was
				const done = !!r && ("done" in r || (r.unread !== undefined && !r.unread.includes(p)));
				ok.set(p, (ok.get(p) ?? true) && done);
			}
		}
		return [...ok].filter(([, v]) => v).map(([p]) => p);
	};

	const anyStage1Read = new Set<string>();
	if (i.precision) {
		unitGaps("Precision reviewer", codeUnits, i.precision.state, i.precision.reads);
		if (i.precision.state.kind === "ran") {
			const precisionRead = readPaths(codeUnits, i.precision.reads);
			out.reread["ai:precision"] = precisionRead;
			for (const p of precisionRead) anyStage1Read.add(p);
		}
	}

	unitGaps("Hunter", codeUnits, i.hunt.state, i.hunt.reads);
	if (i.hunt.state.kind === "ran") {
		const hunterRead = readPaths(codeUnits, i.hunt.reads);
		out.reread["ai:hunt"] = hunterRead;
		for (const p of hunterRead) anyStage1Read.add(p);
	}

	const sourceUnits = plan.units.flatMap((u, k) => (u.source ? [k] : []));
	unitGaps("design review", sourceUnits, i.design.state, i.design.reads, isSource);

	for (const c of i.checks) {
		const expected = Object.keys(c.reads).map(Number);
		const files = c.files ? new Set(c.files) : undefined;
		unitGaps(`check ${c.name}`, expected, { kind: "ran" }, c.reads, files ? (p) => files.has(p) : undefined);
		const read = new Set(readPaths(expected, c.reads));
		const failedPaths = new Set(
			expected
				.filter((k) => {
					const r = c.reads[k];
					return !r || !("done" in r);
				})
				.flatMap((k) => must(plan.units[k], `unknown unit ${k}`).paths),
		);
		// a rule-backed check re-read every file ast-grep scanned (a clean file has no hits to examine)
		const scanned = (c.scanned ?? []).filter((p) => !failedPaths.has(p));
		out.reread[`check:${c.name}`] = [...new Set([...read, ...scanned])];
	}

	out.unread = codePaths.filter((p) => !anyStage1Read.has(p));
	return out;
}
