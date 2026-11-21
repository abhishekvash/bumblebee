/**
 * The gate. Computed from the COMPLETE scanner results + completion records, BEFORE any presentation filtering
 * (anchoring, suppression, dedupe against posted comments, grouping). AI results never influence it.
 */
import { type Finding, fingerprint, isDeterministic } from "../core/finding.ts";
import { redactSecrets } from "../core/redact.ts";
import type { LedgerEntry } from "../durable/docs.ts";
import type { ScanResult } from "../scanners/types.ts";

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
	opts: {
		paused?: boolean;
		checkFindings?: readonly Finding[];
		/** Deterministic `blocking: true` focused checks that could not run: they gate like an incomplete scanner. */
		failedChecks?: readonly { name: string; detail: string }[];
	} = {},
): GateResult {
	const reasons: string[] = [];
	// details come from tool output: redact before they reach the summary / Check Run, and keep them short
	const safe = (d: string) => redactSecrets(d).slice(0, 300);
	const incomplete: GateResult["incomplete"] = scans
		.filter((s) => s.security && s.completion !== "ok" && s.completion !== "skipped")
		.map((s) => ({ scanner: s.scanner, completion: s.completion, ...(s.detail ? { detail: safe(s.detail) } : {}) }));
	for (const i of incomplete)
		reasons.push(
			`Security scanner \`${i.scanner}\` did not complete (${i.completion})${i.detail ? `: ${i.detail}` : ""}. Re-run the check once it is available.`,
		);
	for (const c of opts.failedChecks ?? []) {
		const i = { scanner: `check:${c.name}`, completion: "tool_failed", detail: safe(c.detail) };
		incomplete.push(i);
		reasons.push(`Blocking focused check \`${c.name}\` did not complete: ${i.detail}. Fix the check or re-run.`);
	}

	const blocking: GateResult["blocking"] = [];
	const waived: GateResult["waived"] = [];
	// deterministic focused checks (ast-grep, llm: false, blocking: true) gate like scanners
	const sources: { scanner: string; findings: readonly Finding[] }[] = [
		...scans,
		{ scanner: "checks", findings: (opts.checkFindings ?? []).filter((f) => f.origin.kind === "check") },
	];
	for (const s of sources) {
		for (const f of s.findings) {
			if (!isDeterministic(f) || !f.blocking) continue;
			const fp = fingerprint(f);
			const w = ledger[fp]?.waiver;
			if (w) {
				waived.push({ fp, by: w.by, reason: w.reason });
				continue;
			}
			blocking.push({
				fp,
				title: f.title,
				path: f.path,
				tool: f.origin.kind === "check" ? `check:${f.origin.check}` : s.scanner,
			});
		}
	}
	for (const b of blocking) reasons.push(`\`${b.tool}\`: ${b.title} (${b.path}) [fp \`${b.fp}\`]`);
	const conclusion: GateConclusion =
		incomplete.length > 0 || blocking.length > 0 ? "failure" : opts.paused ? "neutral" : "success";
	return { conclusion, reasons, blocking, incomplete, waived };
}
