/**
 * Markdown rendering for inline comments, the sticky summary, and the Check Run. Hidden markers make every
 * write reconcilable after a crash (see github/outbox.ts).
 */
import type { LedgerEntry } from "../durable/docs.ts";
import { POLICY_VERSION } from "../scanners/policy.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { CommentGroup, Placed } from "./aggregate.ts";
import { isDeterministic } from "./finding.ts";
import type { GateResult } from "./gate.ts";

export const SUMMARY_MARKER = "<!-- bb:summary -->";
export const runMarker = (runId: string) => `<!-- bb:run=${runId} -->`;
export const fpMarker = (fps: readonly string[]) => `<!-- bb:fp=${fps.join(",")} -->`;
export const parseFps = (body: string): string[] => /<!-- bb:fp=([\w,]+) -->/.exec(body)?.[1]?.split(",") ?? [];

const ICON: Record<string, string> = { critical: "🔴", high: "🟠", medium: "🟡", low: "🔵", info: "⚪" };
const MAX_SUMMARY = 60_000;

function originLabel(p: Placed): string {
	const o = p.finding.origin;
	return o.kind === "scanner"
		? o.tool
		: o.kind === "ai"
			? (p.finding.meta?.agreedBy as string[] | undefined)?.length === 2
				? "AI review (Opus + Sol agree)"
				: o.reviewer === "main"
					? "AI review (Opus)"
					: o.reviewer === "lead"
						? "AI review (cross-file)"
						: o.reviewer === "ocr"
							? p.finding.meta?.alsoFoundBy === "opus"
								? "AI review (Sol + Opus agree)"
								: p.finding.meta?.verify === "confirmed"
									? "AI review (Sol, verified by Opus)"
									: "AI review (Sol)"
							: o.reviewer === "hunt"
								? "AI review (Opus)"
								: "AI review (Sol)"
			: o.kind === "check"
				? `check: ${o.check}`
				: "design";
}

export function renderComment(group: CommentGroup, runId: string): string {
	const [first, ...rest] = group.members;
	const f = first!.finding;
	const lines: string[] = [];
	const blocking = group.members.some((m) => m.finding.blocking);
	lines.push(`${ICON[f.severity] ?? ""} **${f.title}**${blocking ? " · ⛔ blocking" : ""}`);
	lines.push("");
	lines.push(f.body);
	if (f.suggestion) lines.push("", "```suggestion", f.suggestion, "```");
	if (rest.length > 0) {
		lines.push("", `Also in this hunk (${rest.length}):`);
		for (const m of rest) lines.push(`- L${m.finding.startLine}: ${m.finding.title}`);
	}
	lines.push(
		"",
		`<sub>${originLabel(first!)} · \`${f.rule}\` · fp ${group.members.map((m) => `\`${m.fp}\``).join(" ")}${isDeterministic(f) ? "" : " · reply to discuss or mark false positive"}</sub>`,
	);
	lines.push(runMarker(runId) + fpMarker(group.members.map((m) => m.fp)));
	return lines.join("\n");
}

export type FunnelRow = { title: string; path: string; line: number; source: string; note: string };
export type FunnelSummary = {
	verifyStatus?: string;
	verifyDetail?: string;
	claims: number;
	confirmed: number;
	unverified: number;
	refutedCount: number;
	hunted: number;
	huntOverlap: number;
	huntAreas?: number;
	notInPrompt?: number;
	merged: number;
	consolidateFailed?: string;
	review: readonly FunnelRow[];
	refuted: readonly FunnelRow[];
};

export type SummaryInput = {
	runId: string;
	headSha: string;
	gate: GateResult;
	scans: readonly ScanResult[];
	posted: number;
	summaryOnly: readonly Placed[];
	openEntries: readonly LedgerEntry[];
	fixedNow: readonly LedgerEntry[];
	possiblyFixed: readonly LedgerEntry[];
	ai: { status: "done" | "skipped" | "failed" | "disabled"; detail?: string; reviewers?: number; findings?: number };
	design?: { status: "done" | "skipped" | "degraded" | "failed" | "disabled"; markdown?: string; detail?: string };
	checks?: { ran: string[]; failed: string[] };
	funnel?: FunnelSummary;
	/** Advisory: the PR looks like several independent changes. */
	stackNudge?: string;
	areas?: readonly { name: string; files: number; lines: number }[];
	/** Generated/lock/build files the AI reviewers skipped. */
	skippedFiles?: readonly string[];
	cost?: { tokens: number; usd: number; models: string[]; fallbackUsed?: boolean };
	configErrors?: readonly string[];
	hidden: number;
	reviewedShas: readonly string[];
};

export function renderSummary(s: SummaryInput): { summary: string; overflow: string } {
	const out: string[] = [SUMMARY_MARKER, "## 🐝 Bumblebee review", ""];
	const gateIcon = s.gate.conclusion === "failure" ? "⛔" : s.gate.conclusion === "success" ? "✅" : "⚪";
	out.push(
		`**Gate: ${gateIcon} ${s.gate.conclusion}** · head \`${s.headSha.slice(0, 7)}\` · policy \`${POLICY_VERSION}\``,
	);
	if (s.gate.reasons.length) out.push("", ...s.gate.reasons.map((r) => `- ${r}`));
	if (s.gate.waived.length)
		out.push("", "**Waivers**", ...s.gate.waived.map((w) => `- \`${w.fp}\` waived by @${w.by}: ${w.reason}`));

	out.push("", "### Security scanners", "| scanner | result | findings | time |", "|---|---|---|---|");
	for (const sc of s.scans) {
		const icon = sc.completion === "ok" ? "✅" : sc.completion === "skipped" ? "➖" : "❌";
		out.push(
			`| ${sc.scanner} | ${icon} ${sc.completion}${sc.detail && sc.completion !== "ok" ? ` (${sc.detail.slice(0, 120)})` : ""} | ${sc.findings.length} | ${(sc.durationMs / 1000).toFixed(1)}s |`,
		);
	}

	const aiLine =
		s.ai.status === "done"
			? `${s.ai.reviewers ?? 0} reviewer(s), ${s.ai.findings ?? 0} finding(s)`
			: s.ai.status === "disabled"
				? "disabled for this PR (bot author or repo config)"
				: `${s.ai.status}${s.ai.detail ? `: ${s.ai.detail}` : ""}`;
	if (s.stackNudge) out.push("", `> 💡 ${s.stackNudge}`);
	out.push("", `### AI review`, aiLine);
	if (s.areas?.length)
		out.push(
			`Large PR: reviewed in ${s.areas.length} areas (${s.areas.map((a) => `\`${a.name}\` ${a.files} files ~${a.lines} lines`).join(", ")}).`,
		);
	if (s.skippedFiles?.length)
		out.push(
			`<details><summary>Not AI-reviewed: ${s.skippedFiles.length} generated, lock or build file(s)</summary>\n\n${s.skippedFiles.map((f) => `- \`${f}\``).join("\n")}\n</details>`,
		);
	if (s.funnel) {
		const d = s.funnel;
		if (d.claims)
			out.push(
				`Opus checked ${d.claims} claim(s) from OCR, checks and linters against the code: ${d.confirmed} confirmed, ${d.unverified} unverified, ${d.refutedCount} refuted with quotes.`,
			);
		if (d.verifyStatus === "failed" || d.verifyStatus === "partial")
			out.push(`> ⚠️ Opus verifier ${d.verifyStatus}; unchecked claims are shown as reported: ${d.verifyDetail ?? ""}`);
		if (d.hunted || d.huntOverlap)
			out.push(
				`Opus independent review${d.huntAreas ? ` (${d.huntAreas} areas)` : ""}: ${d.hunted} finding(s), ${d.huntOverlap} also reported by OCR.`,
			);
		if (d.notInPrompt)
			out.push(
				`${d.notInPrompt} changed file(s) were too large to include in a reviewer's prompt; the reviewer was told to read them directly.`,
			);
		if (d.merged) out.push(`${d.merged} duplicate finding(s) merged across reviewers.`);
		if (d.consolidateFailed)
			out.push(`> ⚠️ Opus consolidation failed; findings placed by severity: ${d.consolidateFailed}`);
		const rows = (xs: readonly FunnelRow[]) =>
			xs.map((r) => `- **${r.title}** · \`${r.path}:${r.line}\` · ${r.source} · ${r.note}`);
		if (d.review.length)
			out.push(
				"",
				`<details><summary>Worth a look (${d.review.length})</summary>`,
				"",
				...rows(d.review),
				"",
				"</details>",
			);
		if (d.refuted.length)
			out.push(
				"",
				`<details><summary>Refuted by Opus (${d.refuted.length})</summary>`,
				"",
				...rows(d.refuted),
				"",
				"</details>",
			);
	}
	if (s.checks && (s.checks.ran.length || s.checks.failed.length)) {
		out.push(
			"",
			"### Focused checks",
			...s.checks.ran.map((c) => `- ✅ ${c}`),
			...s.checks.failed.map((c) => `- ❌ ${c}`),
		);
	}
	if (s.design) {
		out.push("", "### Design");
		if (s.design.status === "done" || s.design.status === "degraded") {
			if (s.design.status === "degraded") out.push(`> ⚠️ degraded sweep: ${s.design.detail ?? "partial"}`);
			out.push(s.design.markdown ?? "_no findings_");
		} else out.push(`${s.design.status}${s.design.detail ? `: ${s.design.detail}` : ""}`);
	}
	out.push(
		"",
		`### Findings`,
		`${s.posted} new inline comment(s) this run · ${s.openEntries.length} open · ${s.hidden} below threshold`,
	);
	if (s.summaryOnly.length) {
		out.push("", "<details><summary>Not on a commented line (" + s.summaryOnly.length + ")</summary>", "");
		for (const p of s.summaryOnly)
			out.push(
				`- ${ICON[p.finding.severity]} **${p.finding.title}** — \`${p.finding.path}:${p.finding.startLine}\` (${originLabel(p)}, fp \`${p.fp}\`)`,
			);
		out.push("", "</details>");
	}
	if (s.fixedNow.length)
		out.push("", "### Fixed since last review", ...s.fixedNow.map((e) => `- ✅ ${e.title} (\`${e.path}\`)`));
	if (s.possiblyFixed.length)
		out.push(
			"",
			"### Possibly fixed (please confirm)",
			...s.possiblyFixed.map((e) => `- ❔ ${e.title} (\`${e.path}\`)`),
		);
	if (s.configErrors?.length) out.push("", "### Config problems (base branch)", ...s.configErrors.map((e) => `- ${e}`));
	if (s.cost)
		out.push(
			"",
			`<sub>Cost: ${s.cost.tokens.toLocaleString()} tokens · ~$${s.cost.usd.toFixed(3)} list-price · ${s.cost.models.join(", ")}${s.cost.fallbackUsed ? " · ⚠️ API-key fallback used" : ""}</sub>`,
		);
	out.push(`<sub>Reviewed: ${s.reviewedShas.map((x) => `\`${x.slice(0, 7)}\``).join(" → ")} · run ${s.runId}</sub>`);
	out.push(runMarker(s.runId));
	const full = out.join("\n");
	if (full.length <= MAX_SUMMARY) return { summary: full, overflow: "" };
	const cut = full.slice(0, MAX_SUMMARY - 200);
	return {
		summary: `${cut}\n\n…truncated, see the Bumblebee check run for the rest.\n${SUMMARY_MARKER}${runMarker(s.runId)}`,
		overflow: full.slice(MAX_SUMMARY - 200),
	};
}

export function renderCheck(
	gate: GateResult,
	scans: readonly ScanResult[],
	overflow: string,
): { title: string; summary: string; text: string } {
	const title =
		gate.conclusion === "failure"
			? `Blocked: ${gate.blocking.length} finding(s), ${gate.incomplete.length} incomplete scanner(s)`
			: gate.conclusion === "success"
				? "No blocking findings"
				: "Neutral";
	const summary = [`Policy \`${POLICY_VERSION}\``, "", ...gate.reasons.map((r) => `- ${r}`)]
		.join("\n")
		.slice(0, 60_000);
	const text = [
		scans.map((s) => `- ${s.scanner}: ${s.completion}, ${s.findings.length} finding(s)`).join("\n"),
		overflow,
	]
		.join("\n\n")
		.slice(0, 60_000);
	return { title, summary, text };
}
