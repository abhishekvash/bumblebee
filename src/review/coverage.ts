/**
 * Coverage (review plan §3.3, §3.6): did every unit get read by every stage that should read it?
 *
 * OCR runs once over the delta with its own grouping, so its coverage is per FILE, mapped onto the plan: the preview
 * (no LLM) gives the expected set and each exclusion's reason; the review's manifest gives completion. Exclusion
 * reasons are an allow-list: OCR's own scope (unsupported extension, binary, deleted, the repo's exclude) is no gap;
 * a size, path or secret exclusion is a gap unless the Opus hunter read the file; anything else is a gap.
 */
import { must } from "../core/must.ts";
import type { OcrReviewOutcome } from "./ocr-review.ts";
import { isSource, type ReviewPlan } from "./plan.ts";

/** Exclusions that are OCR's scope by design: never a gap. */
export const OCR_SCOPE = new Set(["unsupported_ext", "binary", "deleted", "user_exclude"]);
/** Exclusions that are a gap unless the hunter read the file (then a telemetry note). */
export const OCR_GAP_UNLESS_HUNTER = new Set(["too_large", "default_path", "secret_exclude", "provider_directory"]);

const REASON_WORDS: Record<string, string> = {
	too_large: "too large for OCR's prompt",
	default_path: "in a path OCR skips by default",
	secret_exclude: "looks like a secrets file",
	provider_directory: "in a provider directory",
};
export const ocrReasonWords = (r: string) => REASON_WORDS[r] ?? r.replace(/_/g, " ");

export type OcrCoverage = {
	/** Code paths OCR read (completed or reused). */
	read: Set<string>;
	/** Code paths OCR should have read and didn't, with why. */
	gaps: { path: string; reason: string }[];
	/** Exclusions the hunter covered (telemetry only). */
	notes: { path: string; reason: string }[];
};

/**
 * OCR's coverage of the plan's code paths. OCR reviewed `deltaFrom..head`, so a carried path (read whole by the hunter)
 * is neither expected of it nor counted; every other code path is in its range, and one OCR doesn't account for is a
 * gap ("coverage unknown"), never silently out of scope. `hunterRead(path)`: the hunter read the file.
 */
export function ocrCoverage(
	o: OcrReviewOutcome | null | undefined,
	codePaths: readonly string[],
	hunterRead: (path: string) => boolean,
	/** Carried paths: read whole from the merge base by the hunter; OCR (delta range only) is neither expected nor counted. */
	carried: ReadonlySet<string> = new Set(),
): OcrCoverage {
	const out: OcrCoverage = { read: new Set(), gaps: [], notes: [] };
	if (!o) return out; // OCR didn't run (AI off, too large): nothing expected
	const m = o.manifest;
	const manifestExcluded = new Map((m?.excluded ?? []).map((e) => [e.path, e.reason]));
	const completed = new Set([...(m?.completed ?? []), ...(m?.reused ?? [])]);
	const failed = new Map((m?.failed ?? []).map((f) => [f.path, f.classification ?? f.reason ?? "failed"]));
	const waived = new Set(m?.waived ?? []);
	const selected = new Set(m?.selected ?? []);
	const exclusion = (path: string, reason: string) => {
		if (OCR_SCOPE.has(reason)) return;
		if (OCR_GAP_UNLESS_HUNTER.has(reason) && hunterRead(path)) {
			out.notes.push({ path, reason: ocrReasonWords(reason) });
			return;
		}
		out.gaps.push({ path, reason: `OCR skipped it: ${ocrReasonWords(reason)}` });
	};
	const completion = (path: string) => {
		if (m) {
			if (completed.has(path)) out.read.add(path);
			else if (failed.has(path)) out.gaps.push({ path, reason: `OCR failed (${failed.get(path)})` });
			else if (waived.has(path)) out.gaps.push({ path, reason: "OCR waived it" });
			else out.gaps.push({ path, reason: "OCR didn't complete it" });
		} else if (o.status === "done") out.read.add(path);
		else out.gaps.push({ path, reason: `OCR ${o.status}${o.detail ? ` (${o.detail})` : ""}` });
	};
	for (const path of codePaths) {
		if (carried.has(path)) continue;
		const pv = o.preview?.[path];
		if (o.preview) {
			// every non-carried code path is in OCR's range: one the preview doesn't list is unknown, not out of scope
			if (!pv) {
				out.gaps.push({ path, reason: "OCR coverage unknown (not in its preview)" });
				continue;
			}
			if (!pv.willReview) {
				exclusion(path, pv.reason ?? "unknown");
				continue;
			}
			// the size gate isn't applied by the preview: a too-large file shows up only in the manifest's exclusions
			const late = manifestExcluded.get(path);
			if (late) {
				exclusion(path, late);
				continue;
			}
			completion(path);
			continue;
		}
		// no preview: fall back to the manifest's own lists (1.13.13 has `excluded`; 1.13.6 doesn't)
		if (m) {
			const ex = manifestExcluded.get(path);
			if (ex) exclusion(path, ex);
			else if (selected.has(path)) completion(path);
			else out.gaps.push({ path, reason: "OCR coverage unknown (no preview)" });
			continue;
		}
		out.gaps.push({ path, reason: "OCR coverage unknown (no preview, no manifest)" });
	}
	return out;
}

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
	/** Code paths neither the hunter nor OCR read: the next incremental review reads them whole. */
	unread: string[];
	/** Per origin (`ai:hunt`, `ai:ocr`, `check:<name>`): the paths it re-read this run ("possibly fixed" needs it). */
	reread: Record<string, string[]>;
	/** OCR exclusions the hunter covered (telemetry). */
	ocrNotes: { path: string; reason: string }[];
};

export type CoverageInput = {
	plan: ReviewPlan;
	/** AI review on for this PR (config, author, command). */
	aiOn: boolean;
	/** Above the size ceiling and not forced: no per-unit stage ran, on purpose. */
	refused: boolean;
	hunt: { state: StageState; reads?: UnitReads };
	design: { state: StageState; reads?: UnitReads };
	/** LLM checks: the units each one read (its expected set is the keys), and for a rule check the files ast-grep scanned. */
	checks: { name: string; reads: UnitReads; scanned?: string[]; files?: string[] }[];
	ocr: OcrReviewOutcome | null | undefined;
};

/**
 * The one coverage check (plan §3.3): for every stage that should have read something, the expected units it didn't
 * read, grouped by reason. Stages that were off or skipped on purpose (AI off, triage skip, no source, no hits, too
 * large) expect nothing.
 */
export function planCoverage(i: CoverageInput): Coverage {
	const plan = i.plan;
	const codeUnits = plan.units.flatMap((u, k) => (u.aux ? [] : [k]));
	const codePaths = [...new Set(plan.areas.filter((a) => !a.aux).flatMap((a) => a.paths))];
	const out: Coverage = { gaps: [], unread: [], reread: {}, ocrNotes: [] };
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

	unitGaps("Opus hunter", codeUnits, i.hunt.state, i.hunt.reads);
	const hunterRead = new Set(i.hunt.state.kind === "ran" ? readPaths(codeUnits, i.hunt.reads) : []);
	if (i.hunt.state.kind === "ran") out.reread["ai:hunt"] = [...hunterRead];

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

	// OCR reviews only the delta's range: for a carried path (earlier changes never read) only the hunter counts
	const ocr = ocrCoverage(i.ocr, codePaths, (p) => hunterRead.has(p), new Set(plan.carried));
	out.ocrNotes = ocr.notes;
	if (i.ocr) out.reread["ai:ocr"] = [...ocr.read];
	const byReason = new Map<string, string[]>();
	for (const g of ocr.gaps) byReason.set(g.reason, [...(byReason.get(g.reason) ?? []), g.path]);
	for (const [reason, paths] of byReason) {
		const units = codeUnits.filter((k) =>
			must(plan.units[k], `unknown unit ${k}`).paths.some((p) => paths.includes(p)),
		);
		out.gaps.push({ stage: "OCR", units, paths, reason });
	}

	out.unread = codePaths.filter((p) => !hunterRead.has(p) && !ocr.read.has(p));
	return out;
}
