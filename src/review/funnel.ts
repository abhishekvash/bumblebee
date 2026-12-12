/**
 * The review funnel:
 *   stage 1, in parallel: scanners (scan phase), precision reviewer, independent blind hunter, focused checks,
 *            and design review;
 *   stage 2: the verifier checks precision, focused-check and advisory-linter claims against the code
 *            (facts, quotes, reach × impact);
 *   stage 3: the consolidator merges cross-reviewer duplicates and selects inline vs. summary placement.
 * Placement: confirmed at or above minSeverity → inline; confirmed below it or unverified → the summary's review list;
 * refuted with checked quotes → filtered, listed with the quote. Security and blocking findings bypass stage 2.
 */
import type { Context } from "@earendil-works/chord/context";
import { type Finding, fingerprint, isDeterministic, SEVERITY_RANK, type Severity } from "../core/finding.ts";
import { must } from "../core/must.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { commitMessages, prDiff } from "../git/workspace.ts";
import { AnchorMap } from "../github/diff.ts";
import { graphFor } from "../index/imports.ts";
import { services } from "../runtime.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { ChecksOutcome } from "./checks.ts";
import { applyConsolidation, type ConsolidateOutcome, consolidate } from "./consolidate.ts";
import { type HuntOutcome, hunt } from "./hunt.ts";
import { interfaceSlices } from "./interfaces.ts";
import type { AiOutcome, Prepared } from "./pipeline.ts";
import { unitDiff } from "./plan.ts";
import { type PrecisionOutcome, precisionReview } from "./precision.ts";
import { type FunnelRow, type FunnelSummary, sourceLabel } from "./render.ts";
import { buildCallerIndex, formatRepoTree, listRepoPaths } from "./repo-context.ts";
import type { Stage1Unit } from "./stage1-runner.ts";
import { createVerifyStream, verifyClaims, type VerifyOutcome, type VerifyStream } from "./verify.ts";

export type FunnelWork = {
	verify: VerifyOutcome | null;
	hunt: HuntOutcome | null;
	precision?: PrecisionOutcome | null;
	consolidate?: ConsolidateOutcome | null;
};

const diffFor = (p: Prepared) => (paths: readonly string[]) => prDiff(p.mirror, p.deltaFrom, p.headSha, paths);

export type Stage1Prep = {
	units: Stage1Unit[];
	areas: { name: string; paths: string[] }[];
	slicesCut: number;
};

/** Prepare the plan's code units, cross-unit interface slices, repo file tree, and caller index once for Stage 1. */
export async function prepareStage1Units(p: Prepared): Promise<Stage1Prep> {
	const plan = p.plan;
	const codeAreas = plan.areas.map((x, k) => ({ x, k })).filter(({ x }) => !x.aux);
	const areaIndex = new Map(codeAreas.map(({ k }, i) => [k, i]));
	const skippedSet = new Set(plan.skipped);

	// Load repo file tree, static import graph (cached in memory/disk and shared with Design v2), and delta diff once.
	const [repoPaths, graph, deltaDiff] = await Promise.all([
		listRepoPaths(p.mirror, p.headSha, p.base.config.exclude),
		graphFor(p.mirror, p.headSha, p.repo, services().config.paths.atlas).catch(() => undefined),
		p.deltaFrom === p.mergeBase
			? Promise.resolve(p.diff)
			: prDiff(p.mirror, p.deltaFrom, p.headSha, [], p.plan.bigNonCode).catch(() => ""),
	]);

	let slices = new Map<number, string>();
	let slicesCut = 0;
	if (graph && (codeAreas.length > 1 || p.changedPaths.length > p.deltaPaths.length)) {
		const r = await interfaceSlices({
			plan,
			mirror: p.mirror,
			head: p.headSha,
			prPaths: p.changedPaths,
			deltaDiff,
			graph,
		}).catch(() => undefined);
		if (r) {
			slices = r.slices;
			slicesCut = r.cut;
		}
	}

	const codePlanUnits = plan.units
		.map((u, index) => ({ u, index, area: areaIndex.get(u.area) }))
		.filter(
			(x): x is { u: (typeof plan.units)[number]; index: number; area: number } => !x.u.aux && x.area !== undefined,
		);

	const units: Stage1Unit[] = await Promise.all(
		codePlanUnits.map(async ({ u, index, area }) => {
			const slice = slices.get(index);
			const repoTree = formatRepoTree(repoPaths, u.paths);
			const callers = await buildCallerIndex({
				focusPaths: u.paths,
				mirror: p.mirror,
				headSha: p.headSha,
				worktree: p.worktree,
				...(graph ? { graph } : {}),
				diffText: deltaDiff,
				exclude: p.base.config.exclude,
				skipped: skippedSet,
			}).catch(() => "");
			return {
				index,
				area,
				areaName: must(plan.areas[u.area], `unknown area ${u.area}`).name,
				part: u.part,
				of: u.of,
				paths: u.paths,
				diff: async (keep?: (path: string) => boolean) => (await unitDiff(p, u, keep)).text,
				...(slice ? { slice } : {}),
				...(repoTree ? { repoTree } : {}),
				...(callers ? { callers } : {}),
			};
		}),
	);
	return {
		units,
		areas: codeAreas.map(({ x }) => ({ name: x.name, paths: x.paths })),
		slicesCut,
	};
}

/** Primary Stage-1 precision reviewer over the plan's code units. */
export async function precisionStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string; body: string },
	context: Context,
	prep?: Stage1Prep,
	onFindings?: (findings: Finding[]) => void,
): Promise<PrecisionOutcome> {
	const stage1 = prep ?? (await prepareStage1Units(p));
	return precisionReview(
		runtime,
		{
			units: stage1.units,
			areas: stage1.areas,
			commits: () => commitMessages(p.mirror, p.deltaFrom, p.headSha),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			...(p.base.learningsMd ? { learningsMd: p.base.learningsMd } : {}),
			...(p.base.config.background ? { background: p.base.config.background } : {}),
			exclude: p.base.config.exclude,
			...(stage1.slicesCut ? { slicesCut: stage1.slicesCut } : {}),
			...(onFindings ? { onFindings } : {}),
		},
		context,
	);
}

/** Independent blind hunter over the plan's code units. */
export async function huntStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string; body: string },
	context: Context,
	prep?: Stage1Prep,
): Promise<HuntOutcome> {
	const stage1 = prep ?? (await prepareStage1Units(p));
	return hunt(
		runtime,
		{
			units: stage1.units,
			areas: stage1.areas,
			commits: () => commitMessages(p.mirror, p.deltaFrom, p.headSha),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			exclude: p.base.config.exclude,
			...(stage1.slicesCut ? { slicesCut: stage1.slicesCut } : {}),
		},
		context,
	);
}

/** What the verifier checks: precision claims, non-blocking check findings, advisory linter findings at medium+. */
export function claimsFor(
	scans: readonly ScanResult[],
	precision: { findings: readonly Finding[] } | null,
	checks: ChecksOutcome | null,
): Finding[] {
	const advisory = scans
		.filter((s) => !s.security)
		.flatMap((s) => s.findings)
		.filter((f) => f.meta?.preexisting !== true && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium);
	// pre-existing focused-check matches (already on the merge base) are never shown, so they aren't claims either
	return [
		...(precision?.findings ?? []),
		...(checks?.findings ?? []).filter((f) => !f.blocking && f.meta?.preexisting !== true),
		...advisory,
	];
}

export function createVerifyStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string; body: string },
	context: Context,
): VerifyStream {
	return createVerifyStream(
		runtime,
		{
			key: `verify-${p.deltaFrom.slice(0, 8)}-${p.headSha.slice(0, 8)}`,
			diffFor: diffFor(p),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			...(p.base.learningsMd ? { learningsMd: p.base.learningsMd } : {}),
			exclude: p.base.config.exclude,
		},
		context,
	);
}

export function verifyStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string; body: string },
	claims: readonly Finding[],
	context: Context,
) {
	return verifyClaims(
		runtime,
		{
			key: `verify-${p.deltaFrom.slice(0, 8)}-${p.headSha.slice(0, 8)}`,
			candidates: claims,
			diffFor: diffFor(p),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			...(p.base.learningsMd ? { learningsMd: p.base.learningsMd } : {}),
			exclude: p.base.config.exclude,
		},
		context,
	);
}

const overlaps = (a: Finding, b: Finding) =>
	a.path === b.path && a.startLine <= b.endLine + 3 && b.startLine <= a.endLine + 3;

const words = (t: string) =>
	new Set(
		t
			.toLowerCase()
			.split(/[^a-z0-9_]+/)
			.filter((w) => w.length > 3),
	);
/** Two titles about the same thing: at least half the content words of the shorter one appear in the other. */
function similarTitles(a: string, b: string): boolean {
	const [x, y] = [words(a), words(b)];
	const small = x.size <= y.size ? x : y;
	const big = small === x ? y : x;
	if (small.size === 0) return false;
	let shared = 0;
	for (const w of small) if (big.has(w)) shared++;
	return shared / small.size >= 0.5;
}

/**
 * At most this many hunter-only findings per review area (so a big PR isn't capped like a small one), counted
 * separately for findings with a checked quote and those without: a confirmed one never loses its slot to noise.
 */
const HUNT_CAP_PER_AREA = { confirmed: 16, unverified: 8 };

/**
 * Apply verifier checks to stage-1 findings (rewrites keep the original fingerprint via meta.fpTitle) and add the
 * hunter's findings that the precision reviewer didn't already report (an overlap marks the precision finding as
 * found by both).
 */
function applyFunnel(findings: readonly Finding[], fw: FunnelWork | null | undefined): Finding[] {
	if (!fw) return [...findings];
	const out = findings.map((f): Finding => {
		const c = fw.verify?.checks[fingerprint(f)];
		if (!c) return f;
		const meta = {
			...f.meta,
			fpTitle: typeof f.meta?.fpTitle === "string" ? f.meta.fpTitle : f.title,
			verify: c.status,
			...(c.reach ? { reach: c.reach } : {}),
			...(c.impact ? { impact: c.impact } : {}),
			...(c.refutation ? { refutation: c.refutation } : {}),
			...(c.duplicateOf ? { duplicateOf: c.duplicateOf } : {}),
			...(c.trigger ? { trigger: c.trigger } : {}),
			...(c.unanswered ? { unanswered: true } : {}),
			// where the code that refutes the claim is, for the reason in words (the quote itself is not published)
			...(c.status === "refuted" && c.evidence[0]
				? { refutedAt: `${c.evidence[0].path}:${c.evidence[0].startLine}` }
				: {}),
			...(c.status === "unverified" && c.title ? { verifierTitle: true } : {}),
			...(c.evidence[0] ? { quote: `${c.evidence[0].path}:${c.evidence[0].startLine} ${c.evidence[0].quote}` } : {}),
		};
		if (c.status !== "confirmed")
			return {
				...f,
				...(c.severity ? { severity: c.severity } : {}),
				...(c.status === "unverified" && c.title ? { title: c.title } : {}),
				meta,
			};
		const { suggestion: _old, ...rest } = f;
		const suggestion = c.suggestion !== undefined ? c.suggestion : f.suggestion;
		return {
			...rest,
			severity: c.severity ?? f.severity,
			title: c.title ?? f.title,
			body: c.body ?? f.body,
			...(suggestion ? { suggestion } : {}),
			meta,
		};
	});
	const added: Finding[] = [];
	for (const h of fw.hunt?.findings ?? []) {
		// a refuted precision claim nearby is not the same finding: the hunter's stays (the consolidator merges real duplicates)
		const twin = out.findIndex(
			(o) =>
				o.origin.kind === "ai" &&
				(o.origin.reviewer === "precision" || o.origin.reviewer === "ocr") &&
				o.meta?.verify !== "refuted" &&
				overlaps(o, h) &&
				similarTitles(o.title, h.title),
		);
		if (twin >= 0) {
			const o = out[twin];
			if (o) out[twin] = { ...o, meta: { ...o.meta, alsoFoundBy: "hunt" } };
			continue;
		}
		added.push(h);
	}
	// confirmed first, then by severity, so each cap drops the weakest
	added.sort(
		(a, b) =>
			Number(b.meta?.verify === "confirmed") - Number(a.meta?.verify === "confirmed") ||
			SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity],
	);
	const perArea = new Map<string, number>();
	const kept = added.filter((f) => {
		const kind = f.meta?.verify === "confirmed" ? "confirmed" : "unverified";
		const k = `${kind}|${String(f.meta?.areaId ?? f.meta?.area ?? "")}`;
		const n = perArea.get(k) ?? 0;
		perArea.set(k, n + 1);
		return n < HUNT_CAP_PER_AREA[kind];
	});
	return [...out, ...kept];
}

/**
 * Stage 3: the consolidator over everything non-blocking and not from a security scanner (verified precision, hunter,
 * checks, design, linters), after verification. Returns the placements to apply at publish time.
 */
export function consolidateStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string },
	findings: readonly Finding[],
	context: Context,
) {
	return consolidate(
		runtime,
		{
			key: `consolidate-${p.deltaFrom.slice(0, 8)}-${p.headSha.slice(0, 8)}`,
			findings,
			worktree: p.worktree,
			title: pr.title,
			minSeverity: p.base.config.minSeverity,
			...(p.base.config.maxInline !== undefined ? { maxInline: p.base.config.maxInline } : {}),
			areaOf: areaOfPath(p.plan),
			anchorable: (() => {
				const anchors = AnchorMap.fromDiff(p.diff);
				return (f: Finding) => anchors.anchor(f.path, f.startLine, f.endLine, f.side ?? "RIGHT") !== undefined;
			})(),
		},
		context,
	);
}

/**
 * The plan area a finding's path belongs to (consolidator grouping above its budget): its own area, else the area
 * holding its directory, else "other".
 */
function areaOfPath(plan: Prepared["plan"]): (path: string) => string {
	const byPath = new Map<string, string>();
	const byDir = new Map<string, string>();
	for (const a of plan.areas)
		for (const f of a.paths) {
			byPath.set(f, a.name);
			const d = f.split("/").slice(0, -1).join("/");
			if (!byDir.has(d)) byDir.set(d, a.name);
		}
	return (path) => byPath.get(path) ?? byDir.get(path.split("/").slice(0, -1).join("/")) ?? "other";
}

/** Verifier + hunter + consolidator applied to the raw findings, in that order. */
export function finalizeFunnel(findings: readonly Finding[], fw: FunnelWork | null | undefined): Finding[] {
	return applyConsolidation(applyFunnel(findings, fw), fw?.consolidate);
}

/** The AI section of the work product for a funnel run. */
export function funnelOutcome(precision: PrecisionOutcome | null, fw: FunnelWork): AiOutcome {
	if (!precision && !fw.hunt)
		return {
			status: "disabled",
			findings: [],
			reviewers: 0,
			tokens: 0,
			usd: 0,
			models: [],
			fallbackUsed: false,
			ranOrigins: [],
		};
	const v = fw.verify;
	const h = fw.hunt;
	const detail = [
		precision && precision.status !== "done" && precision.status !== "skipped"
			? `Precision reviewer ${precision.status}: ${precision.detail ?? ""}`
			: "",
		v && v.status !== "done" && v.status !== "skipped" ? `Verifier ${v.status}: ${v.detail ?? ""}` : "",
		h && h.status !== "done" && h.status !== "skipped" ? `Hunter ${h.status}: ${h.detail ?? ""}` : "",
	]
		.filter(Boolean)
		.join("; ");
	const ok = (s?: string) => s === "done" || s === "partial";
	const stage1Failed =
		(precision?.status === "failed" || h?.status === "failed") && !ok(precision?.status) && !ok(h?.status);
	return {
		status: stage1Failed ? "failed" : "done",
		...(detail ? { detail } : {}),
		findings: precision?.findings ?? [],
		reviewers: (ok(precision?.status) ? 1 : 0) + (ok(h?.status) ? 1 : 0) + (ok(v?.status) ? 1 : 0),
		tokens: (precision?.tokens ?? 0) + (v?.tokens ?? 0) + (h?.tokens ?? 0),
		usd: 0,
		models: [...new Set([precision?.model, v?.model, h?.model].filter((x): x is string => !!x))],
		fallbackUsed: false,
		// only a complete pass re-reviewed every delta path; a partial one must not mark absent findings possibly fixed
		ranOrigins: [
			...(precision?.status === "done" ? ["ai:precision"] : []),
			...(h?.status === "done" ? ["ai:hunt"] : []),
		],
	};
}

/** A refutation in words, pointing at the code that refutes the claim (the quote itself is not published). */
function refutationWords(f: Finding): string {
	const at = typeof f.meta?.refutedAt === "string" ? ` \`${f.meta.refutedAt}\`` : "";
	switch (f.meta?.refutation ?? "") {
		case "handled_at":
			return `already handled${at ? ` at${at}` : ""}`;
		case "not_a_defect":
			return `intended behaviour${at ? `, see${at}` : ""}`;
		default:
			return `refuted${at ? `, see${at}` : ""}`;
	}
}

export type ClassifiedFunnelEntry = {
	finding: Finding;
	fp: string;
	note?: string;
};

export type ClassifiedFunnel = {
	review: ClassifiedFunnelEntry[];
	minor: ClassifiedFunnelEntry[];
	unchecked: ClassifiedFunnelEntry[];
	refuted: ClassifiedFunnelEntry[];
};

/**
 * Single owner of funnel tier classification (shared by `funnelSummary()` and local TUI/`--agent` hydration).
 */
export function classifyFunnelFindings(
	findings: readonly Finding[],
	minSeverity: Severity,
	alreadyListed: ReadonlySet<string> = new Set(),
): ClassifiedFunnel {
	const v = (f: Finding) => f.meta?.verify;
	const placed = (f: Finding) => f.meta?.placement;
	const listed = findings.filter(
		(f) =>
			!f.blocking &&
			v(f) !== "refuted" &&
			!alreadyListed.has(fingerprint(f)) &&
			f.origin.kind !== "design" &&
			(placed(f) === "summary" ||
				(placed(f) === undefined &&
					(v(f) === "unverified" || (v(f) === "confirmed" && SEVERITY_RANK[f.severity] < SEVERITY_RANK[minSeverity])))),
	);
	const review: ClassifiedFunnelEntry[] = [];
	const minor: ClassifiedFunnelEntry[] = [];
	const unchecked: ClassifiedFunnelEntry[] = [];
	for (const f of listed) {
		const fp = fingerprint(f);
		const hunter = f.origin.kind === "ai" && f.origin.reviewer === "hunt";
		if (hunter) review.push({ finding: f, fp, ...(v(f) === "confirmed" ? {} : { note: "not verified" }) });
		else if (f.origin.kind !== "scanner" && v(f) === "confirmed" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium)
			review.push({ finding: f, fp });
		else if (f.origin.kind === "ai" && v(f) === "unverified" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high)
			review.push({
				finding: f,
				fp,
				note: f.meta?.verifierTitle === true ? "not verified" : "not checked by the verifier",
			});
		else if (f.origin.kind === "ai" && v(f) === "unverified" && f.meta?.verifierTitle !== true)
			unchecked.push({ finding: f, fp });
		else minor.push({ finding: f, fp, ...(v(f) === "unverified" ? { note: "unverified" } : {}) });
	}
	const refuted: ClassifiedFunnelEntry[] = findings
		.filter((f) => v(f) === "refuted")
		.map((f) => ({ finding: f, fp: fingerprint(f), note: refutationWords(f) }));
	return { review, minor, unchecked, refuted };
}

/**
 * Summary data: counts, and the funnel's non-inline findings in tiers. Only `review` (confirmed medium and above, and
 * the hunter's rows) is shown in the PR; confirmed lows, unverified claims and linter rows, claims the verifier never
 * titled, and refuted claims go to the check run.
 */
export function funnelSummary(
	findings: readonly Finding[],
	fw: FunnelWork,
	minSeverity: Severity,
	/** Fingerprints already in "Fix before merge" (an inline comment, or would-be-inline): not repeated in the lists. */
	alreadyListed: ReadonlySet<string> = new Set(),
): FunnelSummary {
	const v = (f: Finding) => f.meta?.verify;
	const row = (e: ClassifiedFunnelEntry): FunnelRow => ({
		title: e.finding.title,
		path: e.finding.path,
		line: e.finding.startLine,
		severity: e.finding.severity,
		source: sourceLabel(e.finding).replace(/^AI review \((.*)\)$/, "$1"),
		verified: v(e.finding) === "confirmed",
		...(isDeterministic(e.finding) ? { deterministic: true } : {}),
		...(typeof e.finding.meta?.rank === "number" ? { rank: e.finding.meta.rank } : {}),
		...(e.note ? { note: e.note } : {}),
	});
	const classified = classifyFunnelFindings(findings, minSeverity, alreadyListed);
	const review = classified.review.map(row);
	const minor = classified.minor.map(row);
	const unchecked = classified.unchecked.map(row);
	const refuted = classified.refuted.map(row);
	const checks = Object.values(fw.verify?.checks ?? {});
	return {
		...(fw.verify
			? { verifyStatus: fw.verify.status, ...(fw.verify.detail ? { verifyDetail: fw.verify.detail } : {}) }
			: {}),
		claims: fw.verify?.candidates ?? 0,
		confirmed: checks.filter((c) => c.status === "confirmed").length,
		unverified: checks.filter((c) => c.status === "unverified").length,
		refutedCount: checks.filter((c) => c.status === "refuted").length,
		unanswered: checks.filter((c) => c.unanswered).length,
		hunted: fw.hunt?.findings.length ?? 0,
		...(fw.hunt?.areas && fw.hunt.areas > 1 ? { huntAreas: fw.hunt.areas } : {}),
		...(fw.hunt?.units && fw.hunt.areas && fw.hunt.units > fw.hunt.areas ? { huntUnits: fw.hunt.units } : {}),
		...(fw.hunt?.slicesCut ? { slicesCut: fw.hunt.slicesCut } : {}),
		huntOverlap: findings.filter((f) => Boolean(f.meta?.alsoFoundBy)).length,
		merged: findings.filter((f) => f.meta?.placement === "merged").length,
		...(fw.consolidate && fw.consolidate.status === "failed"
			? { consolidateFailed: fw.consolidate.detail ?? "failed" }
			: {}),
		review,
		minor,
		unchecked,
		refuted,
	};
}
