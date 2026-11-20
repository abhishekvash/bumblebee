/**
 * The review funnel (default pipeline):
 *   stage 1, in parallel: scanners (scan phase), native OCR review on Astra, focused checks, design review (Astra);
 *   stage 2: one Opus pass (agents/denoise.ts) that verifies, dedupes, re-rates and rewrites stage-1 findings.
 * Security-scanner and blocking findings bypass stage 2. The older pipeline (Opus main + Sol batches) is still
 * available per repo with `pipeline: legacy`.
 */
import type { Context } from "@earendil-works/chord/context";
import { type DenoiseOutcome, denoise } from "../agents/denoise.ts";
import { ROLES } from "../models/index.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { ChecksOutcome } from "./checks.ts";
import { type Finding, originKey, SEVERITY_RANK, type Severity } from "./finding.ts";
import { type OcrReviewOutcome, ocrReview } from "./ocr-review.ts";
import { type AiOutcome, type Prepared, scratchFor } from "./pipeline.ts";
import type { DenoiseRow } from "./render.ts";

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
type RT = any;

/** Native OCR review of the delta. Memoized per task, so a rerun after a crash doesn't pay for it twice. */
export async function ocrStage(runtime: RT, p: Prepared, context: Context): Promise<OcrReviewOutcome> {
	const key = `ocr:${p.deltaFrom.slice(0, 12)}..${p.headSha.slice(0, 12)}`;
	const memo = (await runtime.memo(key, context)) as OcrReviewOutcome | undefined;
	if (memo) return memo;
	const r = await ocrReview({
		bin: "ocr",
		worktree: p.worktree,
		from: p.deltaFrom,
		to: p.headSha,
		model: ROLES.ocr.chain[0]!.modelId,
		effort: ROLES.ocr.thinking,
		...(p.base.ocrRuleJson !== undefined ? { baseRuleJson: p.base.ocrRuleJson } : {}),
		exclude: p.base.config.exclude,
		scratch: scratchFor(p.worktree, "ocr"),
		...(p.base.config.background ? { background: p.base.config.background } : {}),
	});
	if (r.status !== "failed") await runtime.memo(key, r, context);
	return r;
}

export async function denoiseStage(
	runtime: RT,
	p: Prepared,
	pr: { title: string; body: string },
	scans: readonly ScanResult[],
	ocr: OcrReviewOutcome | null,
	checks: ChecksOutcome | null,
	design: { findings: Finding[] } | null,
	context: Context,
): Promise<DenoiseOutcome> {
	const fresh = (f: Finding) => f.meta?.preexisting !== true;
	const security = scans.filter((s) => s.security).flatMap((s) => s.findings.filter(fresh));
	const advisory = scans.filter((s) => !s.security).flatMap((s) => s.findings.filter(fresh));
	const checkFindings = checks?.findings ?? [];
	return denoise(
		runtime,
		{
			key: `denoise-${p.deltaFrom.slice(0, 8)}-${p.headSha.slice(0, 8)}`,
			candidates: [
				...(ocr?.findings ?? []),
				...advisory,
				...checkFindings.filter((f) => !f.blocking),
				...(design?.findings ?? []),
			],
			protected: [...security, ...checkFindings.filter((f) => f.blocking)],
			diff: p.diff,
			title: pr.title,
			body: pr.body,
			worktree: p.worktree,
			changedPaths: p.changedPaths,
			...(p.base.reviewMd ? { reviewMd: p.base.reviewMd } : {}),
			...(p.base.learningsMd ? { learningsMd: p.base.learningsMd } : {}),
		},
		context,
	);
}

/** The AI section of the work product for a funnel run. */
export function funnelOutcome(ocr: OcrReviewOutcome | null, den: DenoiseOutcome | null): AiOutcome {
	if (!ocr)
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
	const detail = [ocr.detail, den?.status === "failed" ? `Opus pass failed, findings unfiltered: ${den.detail}` : ""]
		.filter(Boolean)
		.join("; ");
	return {
		status: ocr.status === "failed" ? "failed" : "done",
		...(detail ? { detail } : {}),
		findings: ocr.findings,
		reviewers: 1 + (den?.status === "done" ? 1 : 0),
		tokens: ocr.tokens + (den?.tokens ?? 0),
		usd: den?.usd ?? 0,
		models: [`ocr/${ROLES.ocr.chain[0]!.modelId}`, ...(den?.model ? [den.model] : [])],
		fallbackUsed: false,
		ranOrigins: [...(ocr.status !== "failed" ? ["ai:ocr"] : []), ...(den?.status === "done" ? ["ai:denoise"] : [])],
	};
}

/** Summary rows: what the Opus pass filtered out (with its reason), and what it kept below the inline threshold. */
export function denoiseSummary(findings: readonly Finding[], d: DenoiseOutcome, minSeverity: Severity) {
	const row = (f: Finding): DenoiseRow => ({
		title: f.title,
		path: f.path,
		line: f.startLine,
		source: originKey(f.origin),
		reason: typeof f.meta?.denoiseReason === "string" ? f.meta.denoiseReason : "",
	});
	return {
		status: d.status,
		...(d.detail ? { detail: d.detail } : {}),
		candidates: d.candidates,
		kept: d.kept,
		dropped: findings.filter((f) => f.meta?.denoise === "dropped").map(row),
		low: findings
			.filter((f) => f.meta?.denoise === "kept" && SEVERITY_RANK[f.severity] < SEVERITY_RANK[minSeverity])
			.map(row),
	};
}
