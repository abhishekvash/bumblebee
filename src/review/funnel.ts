/**
 * The review funnel:
 *   stage 1, in parallel: scanners (scan phase), native OCR review (Sol), focused checks, design review, and the
 *            Opus hunter (independent, blind to OCR);
 *   stage 2: the Opus verifier checks OCR, check and linter claims against the code (facts, quotes, reach × impact).
 * Placement: confirmed at or above minSeverity → inline; confirmed below it or unverified → the summary's review list;
 * refuted with checked quotes → filtered, listed with the quote. Security and blocking findings bypass stage 2.
 */
import type { Context } from "@earendil-works/chord/context";
import { calculateCost } from "@earendil-works/pi-ai/models";
import type { JsonObject } from "@earendil-works/pi-durable";
import { MODEL_DEFAULTS, PIPELINE_DEFAULTS } from "../config/constants.ts";
import { matchesAny } from "../config/repo-config.ts";
import { errorMessage } from "../core/errors.ts";
import { type Finding, fingerprint, isDeterministic, SEVERITY_RANK, type Severity } from "../core/finding.ts";
import { must } from "../core/must.ts";
import { carriedOcr } from "../durable/carry.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { commitMessages, prDiff } from "../git/workspace.ts";
import { AnchorMap } from "../github/diff.ts";
import { graphFor } from "../index/imports.ts";
import { RetryLater } from "../models/admission.ts";
import { DEFAULT_ROLES } from "../models/index.ts";
import { services } from "../runtime.ts";
import { binResolver } from "../scanners/registry.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { ChecksOutcome } from "./checks.ts";
import { applyConsolidation, type ConsolidateOutcome, consolidate } from "./consolidate.ts";
import { type HuntOutcome, type HuntUnit, hunt } from "./hunt.ts";
import { interfaceSlices } from "./interfaces.ts";
import {
	ocrFilesDone,
	type OcrEnvOptions,
	ocrMode,
	type OcrPreview,
	type OcrReviewOutcome,
	ocrPreview,
	ocrReview,
	ocrUsage,
} from "./ocr-review.ts";
import type { AiOutcome, Prepared } from "./pipeline.ts";
import { scratchFor } from "./pipeline.ts";
import { unitDiff } from "./plan.ts";
import { progressCached, progressFiles, progressJob } from "./progress.ts";
import { type FunnelRow, type FunnelSummary, sourceLabel } from "./render.ts";
import { type VerifyOutcome, verifyClaims } from "./verify.ts";

export type FunnelWork = {
	verify: VerifyOutcome | null;
	hunt: HuntOutcome | null;
	consolidate?: ConsolidateOutcome | null;
};

const diffFor = (p: Prepared) => (paths: readonly string[]) => prDiff(p.mirror, p.deltaFrom, p.headSha, paths);

/**
 * OCR's task budget: 30 min plus 3 per unit, at most 180 (plan §3.6; big4's measured OCR stage took 26 min).
 * `override` (from BB_OCR_TIMEOUT_MIN) overrides it; 0 means unlimited.
 */
export function ocrTimeoutMin(units: number, override?: number): number {
	if (override !== undefined) return override;
	return Math.min(
		PIPELINE_DEFAULTS.ocrMaxTimeoutMin,
		Math.max(
			PIPELINE_DEFAULTS.ocrBaseTimeoutMin,
			PIPELINE_DEFAULTS.ocrBaseTimeoutMin + PIPELINE_DEFAULTS.ocrPerUnitTimeoutMin * units,
		),
	);
}

/** Where a task keeps OCR's result for `p`'s delta. */
export const ocrMemoKey = (p: Prepared) => `ocr:${p.deltaFrom.slice(0, 12)}..${p.headSha.slice(0, 12)}`;

/**
 * Native OCR review of the delta. Memoized per task, so a rerun after a crash doesn't pay for it twice.
 * A usage limit stops the stage with `RetryLater` (the caller decides: wait, or stop and come back) unless
 * `acceptPartial` is set (the review's last try): then it goes on with what OCR produced, marked as such.
 */
export async function ocrStage(
	runtime: AnyRuntime,
	p: Prepared,
	context: Context,
	opts: { acceptPartial?: boolean } = {},
): Promise<OcrReviewOutcome> {
	const s = services();
	const ocrEnvOpts: OcrEnvOptions = {
		...(s.config.pipeline.ocrHome ? { home: s.config.pipeline.ocrHome } : {}),
		...(s.config.pipeline.ocrApiKey ? { apiKey: s.config.pipeline.ocrApiKey } : {}),
		extraHeaders: s.config.pipeline.ocrExtraHeaders,
	};
	// the tools dir first (a pinned or stub binary), then PATH
	const ocrBin = binResolver(s.scanners.toolsDir)("ocr");
	const key = ocrMemoKey(p);
	// OCR is told to skip excluded paths; a comment on one anyway is dropped (stored results stay raw)
	const exclude = p.base.config.exclude;
	const kept = (r: OcrReviewOutcome): OcrReviewOutcome =>
		exclude.length ? { ...r, findings: r.findings.filter((f) => !matchesAny(f.path, exclude)) } : r;
	// the preview (no LLM) says which files OCR will review and why it excludes the rest: the expected set for coverage
	const previewKey = `ocr-preview:${p.deltaFrom.slice(0, 12)}..${p.headSha.slice(0, 12)}`;
	let preview = (await runtime.memo<{ files: OcrPreview }>(previewKey, context))?.files;
	let previewError: string | undefined;
	if (!preview)
		try {
			preview = await ocrPreview({
				bin: ocrBin,
				...(s.roles.ocr.chain[0] ? { model: s.roles.ocr.chain[0].modelId } : {}),
				worktree: p.worktree,
				from: p.deltaFrom,
				to: p.headSha,
				...(p.base.ocrRuleJson !== undefined ? { baseRuleJson: p.base.ocrRuleJson } : {}),
				exclude: p.base.config.exclude,
				scratch: scratchFor(p.worktree, "ocr"),
				ocrEnv: ocrEnvOpts,
				signal: runtime.signal,
			});
			await runtime.memo(previewKey, { files: preview }, context);
		} catch (e) {
			if (runtime.signal?.aborted) throw e;
			previewError = errorMessage(e).slice(0, 200);
		}
	const withPreview = (r: OcrReviewOutcome): OcrReviewOutcome => ({
		...r,
		...(preview ? { preview } : {}),
		...(previewError ? { previewError } : {}),
	});
	const job = progressJob("ocr");
	// a result stored before cost meant "billed" priced the ChatGPT login's calls too
	const billedOnly = (r: OcrReviewOutcome): OcrReviewOutcome =>
		ocrMode(ocrEnvOpts) === "api" || !r.usd ? r : { ...r, usd: 0 };
	const reused = (r0: OcrReviewOutcome, source: "replayed" | "carried") => {
		const r = billedOnly(r0);
		progressCached();
		job.settle(r.status === "failed" ? "failed" : "done", { source, findings: r.findings.length });
		return r;
	};
	const memo = (await runtime.memo(key, context)) as OcrReviewOutcome | undefined;
	if (memo) return reused(kept(withPreview(memo)), "replayed");
	// OCR's result from the rate-limited review this one replaces (src/durable/carry.ts)
	const carried = carriedOcr(runtime.taskId);
	if (carried) {
		await runtime.memo(key, carried, context);
		return reused(kept(withPreview(carried as unknown as OcrReviewOutcome)), "carried");
	}
	const ocrPrimary = must(s.roles.ocr.chain[0], "ocr role chain is empty");
	// live progress: OCR reports nothing until it ends, but its session list counts finished files
	job.running();
	const expected = preview ? Object.values(preview).filter((f) => f.willReview).length : undefined;
	const poll = setInterval(() => {
		void ocrFilesDone(ocrBin, p.worktree, p.deltaFrom, p.headSha, ocrPrimary.modelId, runtime.signal, ocrEnvOpts)
			.then((n) => {
				if (n !== undefined) progressFiles(expected ? Math.min(n, expected) : n, expected);
			})
			.catch(() => undefined);
	}, 20_000);
	poll.unref();
	const startedAt = Date.now();
	const r = await ocrReview({
		bin: ocrBin,
		worktree: p.worktree,
		from: p.deltaFrom,
		to: p.headSha,
		model: ocrPrimary.modelId,
		effort: s.roles.ocr.thinking,
		concurrency: s.config.pipeline.ocrConcurrency,
		timeoutMin: ocrTimeoutMin(p.plan.units.filter((u) => !u.aux).length, s.config.pipeline.ocrTimeoutMin),
		ocrEnv: ocrEnvOpts,
		...(p.base.ocrRuleJson !== undefined ? { baseRuleJson: p.base.ocrRuleJson } : {}),
		exclude: p.base.config.exclude,
		scratch: scratchFor(p.worktree, "ocr"),
		...(p.base.config.background ? { background: p.base.config.background } : {}),
		signal: runtime.signal,
	}).finally(() => clearInterval(poll));
	// OCR's calls at list price when they are billed (API mode), like every other stage's; on the ChatGPT login they
	// cost nothing per call
	const usage =
		ocrMode(ocrEnvOpts) === "api"
			? await ocrUsage(ocrBin, p.worktree, p.deltaFrom, p.headSha, startedAt, ocrEnvOpts).catch(() => undefined)
			: undefined;
	const priced = usage && s.models.getModel(ocrPrimary.provider, ocrPrimary.modelId);
	if (usage && priced)
		r.usd = calculateCost(priced, {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: 0,
			totalTokens: usage.input + usage.cacheRead + usage.output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}).total;
	if (!r.quota || opts.acceptPartial)
		job.settle(r.status === "failed" ? "failed" : "done", { findings: r.findings.length });
	// usage limit: stop and come back (a rerun resumes OCR's session) instead of trusting a partial pass. OCR gives no
	// reset time, so the retry time is a guess
	if (r.quota && !opts.acceptPartial)
		throw new RetryLater(Date.now() + PIPELINE_DEFAULTS.ocrQuotaWaitMs, r.detail ?? "OCR usage limit reached", {
			model: `ocr/${ocrPrimary.modelId}`,
			estimated: true,
		});
	// pilot logging: the envelope's keys and coverage counts confirm OCR's output shape (no comment text)
	s.log.info(
		{
			repo: p.repo,
			ocr: {
				keys: r.envelopeKeys,
				terminal: r.manifest?.terminal,
				counts: r.manifest
					? {
							selected: r.manifest.selected.length,
							completed: r.manifest.completed.length,
							reused: r.manifest.reused.length,
							failed: r.manifest.failed.length,
							waived: r.manifest.waived.length,
							excluded: r.manifest.excluded?.length ?? null,
						}
					: null,
				preview: preview ? Object.keys(preview).length : previewError,
			},
		},
		"ocr envelope",
	);
	// a result cut short by a momentary rate limit isn't kept (nor handed to another run): the session resumes cheaply
	if (r.status !== "failed" && !r.quota && !r.throttledOut)
		await runtime.memo(key, JSON.parse(JSON.stringify(r)) as JsonObject, context);
	return kept(withPreview(r));
}

/** The hunter over the plan's code units: one conversation per unit, each with its interface slice. */
export async function huntStage(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { title: string; body: string },
	context: Context,
) {
	const plan = p.plan;
	const codeAreas = plan.areas.map((x, k) => ({ x, k })).filter(({ x }) => !x.aux);
	const areaIndex = new Map(codeAreas.map(({ k }, i) => [k, i]));
	// interface slices need the import graph (built in prepare for a PR bigger than one unit; cached on disk)
	let slices = new Map<number, string>();
	let slicesCut = 0;
	if (plan.graph === "built") {
		const graph = await graphFor(p.mirror, p.headSha, p.repo, services().config.paths.atlas).catch(() => undefined);
		if (graph) {
			const r = await interfaceSlices({
				plan,
				mirror: p.mirror,
				head: p.headSha,
				prPaths: p.changedPaths,
				deltaDiff: await prDiff(p.mirror, p.deltaFrom, p.headSha, [], p.plan.bigNonCode),
				graph,
			}).catch(() => undefined);
			if (r) {
				slices = r.slices;
				slicesCut = r.cut;
			}
		}
	}
	const units: HuntUnit[] = plan.units.flatMap((u, index) => {
		const area = areaIndex.get(u.area);
		if (u.aux || area === undefined) return [];
		const slice = slices.get(index);
		return [
			{
				index,
				area,
				areaName: must(plan.areas[u.area], `unknown area ${u.area}`).name,
				part: u.part,
				of: u.of,
				paths: u.paths,
				diff: async (keep?: (path: string) => boolean) => (await unitDiff(p, u, keep)).text,
				...(slice ? { slice } : {}),
			},
		];
	});
	return hunt(
		runtime,
		{
			units,
			areas: codeAreas.map(({ x }) => ({ name: x.name, paths: x.paths })),
			commits: () => commitMessages(p.mirror, p.deltaFrom, p.headSha),
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			exclude: p.base.config.exclude,
			...(slicesCut ? { slicesCut } : {}),
			parallel: services().config.pipeline.huntParallel,
		},
		context,
	);
}

/** What the verifier checks: OCR claims, non-blocking check findings, advisory linter findings at medium or above. */
export function claimsFor(
	scans: readonly ScanResult[],
	ocr: OcrReviewOutcome | null,
	checks: ChecksOutcome | null,
): Finding[] {
	const advisory = scans
		.filter((s) => !s.security)
		.flatMap((s) => s.findings)
		.filter((f) => f.meta?.preexisting !== true && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium);
	// pre-existing focused-check matches (already on the merge base) are never shown, so they aren't claims either
	return [
		...(ocr?.findings ?? []),
		...(checks?.findings ?? []).filter((f) => !f.blocking && f.meta?.preexisting !== true),
		...advisory,
	];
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
 * hunter's findings that OCR didn't already report (an overlap marks the OCR finding as found by both).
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
		// an unverified claim keeps its body, but takes the verifier's title (OCR's own "title" is its first sentence)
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
		// a refuted OCR claim nearby is not the same finding: the hunter's stays (the consolidator merges real duplicates)
		// the same issue, not just nearby: overlapping lines AND titles that share most of their words (categories are
		// free text from two vocabularies). A distinct bug a few lines away stays its own finding; the consolidator
		// merges real duplicates this can't tell apart.
		const twin = out.findIndex(
			(o) =>
				o.origin.kind === "ai" &&
				o.origin.reviewer === "ocr" &&
				o.meta?.verify !== "refuted" &&
				overlaps(o, h) &&
				similarTitles(o.title, h.title),
		);
		if (twin >= 0) {
			const o = out[twin];
			if (o) out[twin] = { ...o, meta: { ...o.meta, alsoFoundBy: "opus" } };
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
 * Stage 3: the Opus consolidator over everything non-blocking and not from a security scanner (verified OCR, hunter,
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
export function funnelOutcome(
	ocr: OcrReviewOutcome | null,
	fw: FunnelWork,
	ocrModelId: string = DEFAULT_ROLES.ocr.chain[0]?.modelId ?? MODEL_DEFAULTS.ocrModel,
): AiOutcome {
	if (!ocr && !fw.hunt)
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
		ocr?.detail,
		v && v.status !== "done" && v.status !== "skipped" ? `Opus verifier ${v.status}: ${v.detail ?? ""}` : "",
		h && h.status !== "done" && h.status !== "skipped" ? `Opus hunter ${h.status}: ${h.detail ?? ""}` : "",
	]
		.filter(Boolean)
		.join("; ");
	const ok = (s?: string) => s === "done" || s === "partial";
	return {
		status: ocr?.status === "failed" && !ok(h?.status) ? "failed" : "done",
		...(detail ? { detail } : {}),
		findings: ocr?.findings ?? [],
		reviewers: (ok(ocr?.status) ? 1 : 0) + (ok(h?.status) ? 1 : 0) + (ok(v?.status) ? 1 : 0),
		tokens: (ocr?.tokens ?? 0) + (v?.tokens ?? 0) + (h?.tokens ?? 0),
		usd: (ocr?.usd ?? 0) + (v?.usd ?? 0) + (h?.usd ?? 0),
		models: [`ocr/${ocrModelId}`, ...new Set([v?.model, h?.model].filter((x): x is string => !!x))],
		fallbackUsed: false,
		// only a complete pass re-reviewed every delta path; a partial one must not mark absent findings possibly fixed
		ranOrigins: [...(ocr?.status === "done" ? ["ai:ocr"] : []), ...(h?.status === "done" ? ["ai:hunt"] : [])],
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
	const row = (f: Finding, note?: string): FunnelRow => ({
		title: f.title,
		path: f.path,
		line: f.startLine,
		severity: f.severity,
		source: sourceLabel(f).replace(/^AI review \((.*)\)$/, "$1"),
		verified: v(f) === "confirmed",
		...(isDeterministic(f) ? { deterministic: true } : {}),
		...(typeof f.meta?.rank === "number" ? { rank: f.meta.rank } : {}),
		...(note ? { note } : {}),
	});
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
	const review: FunnelRow[] = [];
	const minor: FunnelRow[] = [];
	const unchecked: FunnelRow[] = [];
	for (const f of listed) {
		const hunter = f.origin.kind === "ai" && f.origin.reviewer === "hunt";
		if (hunter) review.push(row(f, v(f) === "confirmed" ? undefined : "not verified"));
		else if (f.origin.kind !== "scanner" && v(f) === "confirmed" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.medium)
			review.push(row(f));
		// an unverified AI claim at high or critical is too costly to hide in the check run: listed, marked as such
		else if (f.origin.kind === "ai" && v(f) === "unverified" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.high)
			review.push(row(f, f.meta?.verifierTitle === true ? "not verified" : "not checked by the verifier"));
		// an AI claim the verifier gave no title: its "title" is the reviewer's first sentence, shown as a quote
		else if (f.origin.kind === "ai" && v(f) === "unverified" && f.meta?.verifierTitle !== true) unchecked.push(row(f));
		else minor.push(row(f, v(f) === "unverified" ? "unverified" : undefined));
	}
	const refuted = findings.filter((f) => v(f) === "refuted").map((f) => row(f, refutationWords(f)));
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
		huntOverlap: findings.filter((f) => f.meta?.alsoFoundBy === "opus").length,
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
