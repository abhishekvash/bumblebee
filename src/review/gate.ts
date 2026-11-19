/**
 * The gate. Computed from the COMPLETE scanner results + completion records, BEFORE any presentation filtering
 * (anchoring, suppression, dedupe against posted comments, grouping). AI results never influence it.
 */
import type { LedgerEntry } from "../durable/docs.ts";
import type { ScanResult } from "../scanners/types.ts";
import { fingerprint, isDeterministic } from "./finding.ts";

export type GateConclusion = "success" | "failure" | "neutral";
export type GateResult = {
	readonly conclusion: GateConclusion;
	readonly reasons: string[];
	readonly blocking: { fp: string; title: string; path: string; tool: string }[];
	readonly incomplete: { scanner: string; completion: string; detail?: string }[];
	readonly waived: { fp: string; by: string; reason: string }[];
};

export function computeGate(
	scans: readonly ScanResult[],
	ledger: Readonly<Record<string, LedgerEntry>>,
	opts: { paused?: boolean } = {},
): GateResult {
	const reasons: string[] = [];
	const incomplete = scans
		.filter((s) => s.security && s.completion !== "ok" && s.completion !== "skipped")
		.map((s) => ({ scanner: s.scanner, completion: s.completion, ...(s.detail ? { detail: s.detail } : {}) }));
	for (const i of incomplete)
		reasons.push(
			`Security scanner \`${i.scanner}\` did not complete (${i.completion})${i.detail ? `: ${i.detail}` : ""}. Re-run the check once it is available.`,
		);

	const blocking: GateResult["blocking"] = [];
	const waived: GateResult["waived"] = [];
	for (const s of scans) {
		for (const f of s.findings) {
			if (!isDeterministic(f) || !f.blocking) continue;
			const fp = fingerprint(f);
			const w = ledger[fp]?.waiver;
			if (w) {
				waived.push({ fp, by: w.by, reason: w.reason });
				continue;
			}
			blocking.push({ fp, title: f.title, path: f.path, tool: s.scanner });
		}
	}
	for (const b of blocking) reasons.push(`\`${b.tool}\`: ${b.title} (${b.path}) [fp \`${b.fp}\`]`);
	const conclusion: GateConclusion =
		incomplete.length > 0 || blocking.length > 0 ? "failure" : opts.paused ? "neutral" : "success";
	return { conclusion, reasons, blocking, incomplete, waived };
}
