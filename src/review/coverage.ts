/**
 * Coverage (review plan §3.3, §3.6): did every unit get read by every stage that should read it?
 *
 * OCR runs once over the delta with its own grouping, so its coverage is per FILE, mapped onto the plan: the preview
 * (no LLM) gives the expected set and each exclusion's reason; the review's manifest gives completion. Exclusion
 * reasons are an allow-list: OCR's own scope (unsupported extension, binary, deleted, the repo's exclude) is no gap;
 * a size, path or secret exclusion is a gap unless the Opus hunter read the file; anything else is a gap.
 */
import type { OcrReviewOutcome } from "./ocr-review.ts";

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
 * OCR's coverage of the plan's code paths. `inRange`: OCR reviewed `deltaFrom..head`, so a carried path (diffed from
 * the merge base) that isn't in OCR's preview is not expected of it. `hunterRead(path)`: the hunter read the file.
 */
export function ocrCoverage(
	o: OcrReviewOutcome | null | undefined,
	codePaths: readonly string[],
	hunterRead: (path: string) => boolean,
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
		const pv = o.preview?.[path];
		if (o.preview) {
			if (!pv) continue; // not in OCR's range (a carried path): not expected of OCR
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
			else if (!m.excluded) out.gaps.push({ path, reason: "OCR coverage unknown (no preview)" });
			// with an `excluded` list, a path in neither list is outside OCR's range (a carried path)
			continue;
		}
		out.gaps.push({ path, reason: "OCR coverage unknown (no preview, no manifest)" });
	}
	return out;
}
