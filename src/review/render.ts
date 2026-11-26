/**
 * Markdown rendering for inline comments, the sticky summary, and the Check Run. Hidden markers make every
 * write reconcilable after a crash (see github/outbox.ts).
 */
import { type Finding, isDeterministic, SEVERITY_RANK, type Severity } from "../core/finding.ts";
import { must } from "../core/must.ts";
import { redactSecrets } from "../core/redact.ts";
import type { LedgerEntry, StoredOverview } from "../durable/docs.ts";
import { POLICY_VERSION } from "../scanners/policy.ts";
import type { ScanResult } from "../scanners/types.ts";
import type { CommentGroup } from "./aggregate.ts";
import type { ApprovalDecision } from "./approval.ts";
import {
	type ConfidenceBand,
	type ConfidenceResult,
	countsTowardMerge,
	type HumanReviewTrigger,
} from "./confidence.ts";
import type { GateResult } from "./gate.ts";
import {
	clean,
	DESCRIPTION_END,
	DESCRIPTION_START,
	fpMarker,
	parseFps,
	runMarker,
	sanitizeNarratorText,
	SUMMARY_MARKER,
} from "./markers.ts";
import { fenceFor, fitSuggestion } from "./suggestion.ts";

export { clean, fpMarker, parseFps, runMarker, SUMMARY_MARKER };

const ICON: Record<string, string> = { critical: "🔴", high: "🟠", medium: "🟡", low: "🔵", info: "⚪" };
const CONF_ICON: Record<ConfidenceBand, string> = { 5: "🟢", 4: "🟡", 3: "🟠", 2: "🔴", 1: "⛔" };
const CHANGE_LABEL: Record<StoredOverview["changeType"], string> = {
	engineering: "Engineering",
	product: "Product / UX",
	mixed: "Mixed (Engineering + Product / UX)",
};
const MAX_SUMMARY = 60_000;

function aiLabel(f: Finding, reviewer: string): string {
	const meta = f.meta;
	if (meta?.agreedBy?.length === 2) return "AI review (Opus + Sol agree)";
	switch (reviewer) {
		case "hunt":
			return "AI review (Opus)";
		case "ocr":
			if (meta?.alsoFoundBy === "opus") return "AI review (Sol + Opus agree)";
			if (meta?.verify === "confirmed") return "AI review (Sol, verified by Opus)";
			return "AI review (Sol)";
		default:
			return "AI review (Sol)";
	}
}

/** Who reported a finding, in words. */
export function sourceLabel(f: Finding): string {
	const o = f.origin;
	switch (o.kind) {
		case "scanner":
			return o.tool;
		case "ai":
			return aiLabel(f, o.reviewer);
		case "check":
			return `check: ${o.check}`;
		case "design":
			return "design";
	}
}

/** A suggestion replaces the commented range: only offer it when the anchor covers exactly the finding's lines. */
function suggestionApplies(group: CommentGroup, f: Finding): boolean {
	const a = group.anchor;
	if (a.side !== "RIGHT" || (f.side ?? "RIGHT") !== "RIGHT" || a.path !== f.path) return false;
	const start = a.kind === "range" ? a.startLine : a.line;
	return start === f.startLine && a.line === f.endLine;
}

/**
 * `original`: the head text of the first finding's lines, when known. A suggestion is offered as a one-click change
 * only when it fits those lines (review/suggestion.ts); otherwise it is shown as a plain code block.
 */
export function renderComment(group: CommentGroup, runId: string, original?: readonly string[]): string {
	const [first, ...rest] = group.members;
	const f = must(first, "comment group must have at least one member").finding;
	const lines: string[] = [];
	const blocking = group.members.some((m) => m.finding.blocking);
	lines.push(`${ICON[f.severity] ?? ""} **${clean(f.title)}**${blocking ? " · ⛔ blocking" : ""}`);
	lines.push("");
	lines.push(clean(f.body));
	if (f.suggestion?.trim()) {
		const fit = fitSuggestion(f.suggestion, {
			path: f.path,
			rangeLines: f.endLine - f.startLine + 1,
			...(original ? { original } : {}),
		});
		// a suggestion containing a fence line would close ours early; it isn't offered as a one-click change then
		if (fit.ok && suggestionApplies(group, f) && !/^\s*(`{3,}|~{3,})/m.test(fit.text))
			lines.push("", "```suggestion", redactSecrets(fit.text), "```");
		else {
			const text = clean(f.suggestion);
			const fence = fenceFor(text);
			lines.push("", "Possible fix:", "", fence, text, fence);
		}
	}
	// a thread holds one finding (aggregate); should one ever carry more, each gets its own explanation
	for (const m of rest)
		lines.push("", `#### ${ICON[m.finding.severity] ?? ""} ${clean(m.finding.title)}`, "", clean(m.finding.body));
	lines.push(
		"",
		`<sub>${sourceLabel(f)} · \`${f.rule}\` · fp ${group.members.map((m) => `\`${m.fp}\``).join(" ")}${isDeterministic(f) ? "" : " · reply to discuss or mark false positive"}</sub>`,
	);
	lines.push(runMarker(runId) + fpMarker(group.members.map((m) => m.fp)));
	return lines.join("\n");
}

/** One row of the funnel's lists. `note`: a short remark (verdict, "not verified", a refutation reason in words). */
export type FunnelRow = {
	title: string;
	path: string;
	line: number;
	severity: Severity;
	source: string;
	/** Confirmed with checked quotes (verifier or hunter). */
	verified?: boolean;
	/** From a deterministic tool (a scanner, an ast-grep check): there's nothing to verify. */
	deterministic?: boolean;
	/** The consolidator's rank (1 = most important), when it ranked the finding. */
	rank?: number;
	note?: string;
};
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
	/** Hunter conversations (plan units), when more than the areas (a huge file is read in parts). */
	huntUnits?: number;
	/** Interface slices cut at their size cap. */
	slicesCut?: number;
	merged: number;
	consolidateFailed?: string;
	/** Claims no verifier chunk answered (a failed chunk, or ids left out). */
	unanswered?: number;
	/** Shown in the PR ("Worth a look"): confirmed medium and above, and the hunter's rows. */
	review: readonly FunnelRow[];
	/** Check run only: confirmed lows, unverified claims with a verifier title, linter rows. */
	minor: readonly FunnelRow[];
	/** Check run only: unverified AI claims the verifier gave no title (the title is the reviewer's first sentence). */
	unchecked: readonly FunnelRow[];
	/** Check run only: refuted claims, the reason in words. */
	refuted: readonly FunnelRow[];
};

export type SummaryInput = {
	runId: string;
	headSha: string;
	/** For links to inline comments. */
	pr: { owner: string; repo: string; number: number };
	/** Root comment ids of review threads resolved in GitHub: those findings leave "Fix before merge" (blocking ones stay). */
	resolvedComments?: ReadonlySet<number>;
	/** Subset of `resolvedComments` resolved by a non-author writer (stays hidden even if an AI recheck ran). */
	writerResolvedComments?: ReadonlySet<number>;
	gate: GateResult;
	scans: readonly ScanResult[];
	/** Inline comments posted by this run. */
	posted: number;
	openEntries: readonly LedgerEntry[];
	fixedNow: readonly LedgerEntry[];
	possiblyFixed: readonly LedgerEntry[];
	ai: { status: "done" | "skipped" | "failed" | "disabled"; detail?: string; reviewers?: number; findings?: number };
	design?: { status: "done" | "skipped" | "degraded" | "failed" | "disabled"; markdown?: string; detail?: string };
	checks?: { ran: string[]; failed: string[] };
	funnel?: FunnelSummary;
	confidence?: ConfidenceResult;
	showConfidence?: boolean;
	/** Present only when the repo enabled `confidence.autoApprove`. */
	autoApprove?: ApprovalDecision;
	humanTriggers?: readonly HumanReviewTrigger[];
	recheck?: { checked: number; fixed: number; stillOpen: number; status?: string; detail?: string };
	describe?: { status: string; mode?: string; detail?: string };
	threadsUnavailable?: boolean;
	/** Advisory: the PR looks like several independent changes. */
	stackNudge?: string;
	/** The size policy (review plan): a large PR's note, a refused PR's headline, a forced review's cost. */
	size?: SizeNote;
	/** Coverage gaps: units a stage should have read and didn't (review plan §3.3). */
	gaps?: readonly { stage: string; units: number[]; paths: string[]; reason: string }[];
	/** OCR exclusions the Opus hunter read instead (telemetry). */
	ocrNotes?: readonly { path: string; reason: string }[];
	areas?: readonly { name: string; files: number; lines: number }[];
	/** Generated/lock/build files the AI reviewers skipped. */
	skippedFiles?: readonly string[];
	cost?: { tokens: number; usd: number; models: string[]; fallbackUsed?: boolean };
	configErrors?: readonly string[];
	reviewedShas: readonly string[];
};

/** Row caps of the summary's lists; what doesn't fit (cap or size) is listed in the check run. */
const FIX_ROWS = 50;
const WORTH_ROWS = 25;
const CHECK_BUDGET = 55_000;
const FIXED_ROWS = 20;
const GATE_SCOPE =
	"It checks only blocking scanners (secrets, new vulnerable dependencies, curated security rules) and blocking focused checks. AI findings are advisory and never block.";
const MORE = (n: number) => `- …+${n} more in the check run`;

const rank = (s: Severity) => SEVERITY_RANK[s] ?? 0;
// one line, no backticks of its own: a PR path can hold either, and either would end the span
const code = (t: string) =>
	`\`${clean(t)
		.replace(/`/g, "'")
		.replace(/[\r\n]+/g, " ")}\``;

/** The ledger's origin key in words, short. */
function originShort(origin: string): string {
	if (origin.startsWith("scanner:")) return origin.slice(8);
	if (origin.startsWith("check:")) return `check ${origin.slice(6)}`;
	if (origin.startsWith("ai:")) return "AI";
	return origin;
}

/** Rows ordered for grouping by file: files by their worst severity, then path; rows by severity, then line. */
function byFile(rows: readonly FunnelRow[]): FunnelRow[] {
	const worst = new Map<string, number>();
	for (const r of rows) worst.set(r.path, Math.max(worst.get(r.path) ?? 0, rank(r.severity)));
	return [...rows].sort(
		(a, b) =>
			(worst.get(b.path) ?? 0) - (worst.get(a.path) ?? 0) ||
			a.path.localeCompare(b.path) ||
			rank(b.severity) - rank(a.severity) ||
			a.line - b.line,
	);
}

/** Rows by importance, for choosing which to show: severity, then verified, then the consolidator's rank. */
function byImportance(rows: readonly FunnelRow[]): FunnelRow[] {
	return [...rows].sort(
		(a, b) =>
			rank(b.severity) - rank(a.severity) ||
			Number(!!b.verified) - Number(!!a.verified) ||
			(a.rank ?? 999) - (b.rank ?? 999) ||
			a.path.localeCompare(b.path) ||
			a.line - b.line,
	);
}

/**
 * File-grouped rows (input already ordered by `byFile`): a bold path line, then one line per finding. One entry per
 * finding (a file's first finding carries its path line), so a list can be cut between findings.
 */
function groupedLines(rows: readonly FunnelRow[]): string[] {
	const out: string[] = [];
	let file: string | undefined;
	for (const r of rows) {
		const row = `- ${ICON[r.severity] ?? ""} **${clean(r.title)}** · L${r.line} · ${r.source}${r.note ? ` · ${r.note}` : ""}`;
		if (r.path !== file) {
			out.push(`${file !== undefined ? "\n" : ""}**${code(r.path)}**\n${row}`);
			file = r.path;
		} else out.push(row);
	}
	return out;
}

/** Markdown split into units that never cut a `<details>` block apart. */
function blockUnits(md: string): string[] {
	const units: string[] = [];
	let cur: string[] = [];
	let depth = 0;
	for (const line of md.split("\n")) {
		cur.push(line);
		depth += (line.match(/<details>/g) ?? []).length - (line.match(/<\/details>/g) ?? []).length;
		if (depth <= 0) {
			units.push(cur.join("\n"));
			cur = [];
			depth = 0;
		}
	}
	if (cur.length) units.push(cur.join("\n"));
	return units;
}

/** A check-run section: its header and full count always appear; `weight` is its share of the space. */
type CheckSection = { title: string; count: number; units: string[]; weight: number };

/**
 * The check run's text within `budget`. Every section keeps its header and count; the space for rows is shared by
 * weight (a section that needs less than its share gives the rest back), and each section is cut between rows with
 * "…N more not shown". Sections appear in the given order (most important first).
 */
function fitSections(sections: readonly CheckSection[], budget: number): string {
	const xs = sections.filter((x) => x.count > 0 || x.units.length > 0);
	const head = (x: CheckSection) => `## ${x.title} (${x.count})`;
	const TAIL = 80;
	let left = budget - xs.reduce((n, x) => n + head(x).length + 2 + TAIL + 2, 0);
	const need = xs.map((x) => x.units.reduce((n, u) => n + u.length + 1, 0));
	const alloc = xs.map(() => 0);
	let active = xs.map((_, i) => i).filter((i) => (need[i] ?? 0) > 0);
	while (active.length && left > 0) {
		const total = active.reduce((n, i) => n + must(xs[i], `missing section ${i}`).weight, 0);
		const fits = active.filter((i) => (need[i] ?? 0) <= (left * must(xs[i], `missing section ${i}`).weight) / total);
		if (fits.length === 0) {
			for (const i of active) alloc[i] = Math.floor((left * must(xs[i], `missing section ${i}`).weight) / total);
			break;
		}
		for (const i of fits) {
			const needed = need[i] ?? 0;
			alloc[i] = needed;
			left -= needed;
		}
		active = active.filter((i) => !fits.includes(i));
	}
	const out: string[] = [];
	xs.forEach((x, i) => {
		let used = 0;
		let shown = 0;
		const limit = alloc[i] ?? 0;
		while (shown < x.units.length) {
			const unit = x.units[shown];
			if (unit === undefined || used + unit.length + 1 > limit) break;
			used += unit.length + 1;
			shown++;
		}
		out.push(head(x), "", ...x.units.slice(0, shown));
		if (shown < x.units.length) out.push(`…${x.units.length - shown} more not shown (check run size limit).`);
		out.push("");
	});
	return out.join("\n");
}

/**
 * The longest prefix of `rows` (at most `cap`) whose rendering fits `budget`. Lists are cut only between rows, and a
 * cut list ends with "+N more in the check run".
 */
function fitRows<T>(
	rows: readonly T[],
	cap: number,
	budget: number,
	render: (shown: readonly T[], more: number) => string,
): { text: string; shown: number } {
	let n = Math.min(cap, rows.length);
	while (n > 0 && render(rows.slice(0, n), rows.length - n).length > budget) n--;
	return { text: render(rows.slice(0, n), rows.length - n), shown: n };
}

export type SizeNote = {
	kind: "large" | "refused" | "forced";
	units: number;
	lines: number;
	estimate: { opus: number; minutes: number; usd: number };
	top?: { dir: string; share: number; units: number }[];
	deletedShare?: number;
	forcedBy?: { by: string; via: "label" | "command" };
	actual?: { minutes: number; usd: number };
	/** The review's calls are billed (an API key): dollar figures are shown. On a subscription they'd be made up. */
	billed?: boolean;
};

/**
 * Text from the PR (a path) or from a model that read it (a topic), as plain words on one line: no code spans, line
 * breaks or markup of its own, and nothing that mentions, links or embeds (the sanitizer runs on the whole joined
 * line, so two pieces can't pair up across the join).
 */
export function plainText(s: string): string {
	return sanitizeNarratorText(
		s
			.replace(/[`\\]/g, "'")
			// oxlint-disable-next-line no-control-regex -- removing control characters is the point
			.replace(/[\s\x00-\x1f\x7f]+/g, " ")
			.trim(),
	);
}

/** A CODEOWNERS owner as a real mention (`@login`, `@org/team`); anything else (an email) as code, never a ping. */
export function ownerMention(owner: string): string {
	return /^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9._-]+)?$/.test(owner) ? owner : code(owner);
}

/** "45 min" or "3.1 h". */
const duration = (min: number) => (min < 90 ? `${Math.max(1, Math.round(min))} min` : `${(min / 60).toFixed(1)} h`);

/** The size policy's line at the top of the summary (plan §3.8). */
export function renderSize(n: SizeNote): string {
	const lines = `~${n.lines.toLocaleString("en-US")} lines`;
	if (n.kind === "large")
		return `> 💡 This PR is large (${n.units} units, ${lines}, about ${duration(n.estimate.minutes)}). Consider stacking.`;
	if (n.kind === "forced") {
		const by = n.forcedBy ? ` (by @${clean(n.forcedBy.by)}, ${n.forcedBy.via})` : "";
		const usd = (x: number) => (n.billed ? ` / ~$${Math.round(x)}` : "");
		// what was spent is shown whenever something was billed (a fallback to an API key included)
		const spent = n.actual && n.actual.usd >= 0.01 ? ` / ~$${Math.round(n.actual.usd)}` : "";
		const actual = n.actual ? `; actual ${duration(n.actual.minutes)}${spent}` : "";
		return `> ⚠️ **Forced full review**${by}: ${n.units} units, ${lines}. Estimated ${duration(n.estimate.minutes)}${usd(n.estimate.usd)}${actual}.`;
	}
	const top = (n.top ?? [])
		.map((t) => `${code(t.dir)} ~${t.units} unit${t.units === 1 ? "" : "s"} (${Math.round(t.share * 100)}%)`)
		.join(", ");
	const del =
		n.deletedShare !== undefined && n.deletedShare >= 0.2
			? ` ${Math.round(n.deletedShare * 100)}% of the changed lines are deletions.`
			: "";
	return [
		`> ⚠️ **Not AI-reviewed:** this PR is too large for an automatic review (${n.units} units, ${lines}; a full review would take about ${duration(n.estimate.minutes)}${n.billed ? ` and ~$${n.estimate.usd}` : ""}).`,
		top ? ` Most of it is in: ${top}.` : "",
		del,
		" To fix: stack the PR into smaller ones, or add generated or vendored paths to `exclude` in `.bumblebee/config.yml` on the default branch (config is never read from the PR).",
		" A maintainer can force a full review with `@bumblebee review --force` (this commit) or the `bumblebee:force-review` label (while it stays).",
		" Scanners and the merge gate ran as usual.",
	].join("");
}

/**
 * Coverage gaps in words. `short`: at most 5 stage entries, each with at most 3 names and "+N more" (the summary);
 * `full`: every gap with every path (the check run).
 */
export function gapSummary(gaps: readonly { stage: string; paths: string[]; units: number[]; reason: string }[]): {
	short: string[];
	full: string[];
} {
	const byStage = new Map<string, typeof gaps>();
	for (const g of gaps) byStage.set(g.stage, [...(byStage.get(g.stage) ?? []), g]);
	const stages = [...byStage.entries()];
	const short = stages.slice(0, 5).map(([stage, gs]) => {
		const paths = [...new Set(gs.flatMap((g) => g.paths))];
		const reasons = [...new Set(gs.map((g) => g.reason))];
		const names = paths.slice(0, 3).map(code).join(", ");
		return `${stage} didn't read ${paths.length} file(s) (${names}${paths.length > 3 ? `, +${paths.length - 3} more` : ""}): ${clean(reasons.slice(0, 2).join("; ").slice(0, 200))}${reasons.length > 2 ? "; …" : ""}`;
	});
	if (stages.length > 5) short.push(`+${stages.length - 5} more stage(s) (listed in the check run)`);
	// one row per 20 paths, each with its stage and reason: the check run cuts only between rows, so a big gap
	// (OCR failing on a forced review) still names its files up to the size limit
	const full = gaps.flatMap((g) => {
		const rows: string[] = [];
		for (let k = 0; k < Math.max(1, g.paths.length); k += 20)
			rows.push(
				`- ${g.stage}: ${clean(g.reason)}${g.paths.length > 20 ? ` (${k + 1}–${Math.min(k + 20, g.paths.length)} of ${g.paths.length})` : ""}: ${g.paths
					.slice(k, k + 20)
					.map(code)
					.join(", ")}`,
			);
		return rows;
	});
	return { short, full };
}

export function renderSummary(s: SummaryInput): { summary: string; checkText: string } {
	const prUrl = `https://github.com/${s.pr.owner}/${s.pr.repo}/pull/${s.pr.number}`;
	const d = s.funnel;

	// --- fixed parts (bounded)
	const head: string[] = [SUMMARY_MARKER, "## 🐝 Bumblebee review", ""];
	const verdict =
		s.gate.conclusion === "failure"
			? "**Merge gate: ⛔ blocked.**"
			: s.gate.conclusion === "success"
				? "**Merge gate: ✅ passed.**"
				: "**Merge gate: ⚪ neutral** (paused).";
	head.push(`${verdict} ${GATE_SCOPE}`);
	if (s.confidence && s.showConfidence !== false) {
		head.push(
			`**Merge confidence: ${CONF_ICON[s.confidence.band]} ${s.confidence.band}/5** — ${clean(s.confidence.headline)}. ${clean(s.confidence.reason)}`,
		);
	}
	if (s.autoApprove) {
		head.push(
			s.autoApprove.approve
				? "**Auto-approval: ✅ eligible** — 5/5 with full coverage, a passing gate, and no unmet human-review triggers."
				: `**Auto-approval: not eligible** — ${clean(s.autoApprove.reasons.join("; "))}.`,
		);
	}
	head.push(`<sub>head \`${s.headSha.slice(0, 7)}\` · policy \`${POLICY_VERSION}\`</sub>`);
	// blocking findings are rows of "Fix before merge"; what's left are scanners and checks that didn't complete
	const findingReason = (r: string) => s.gate.blocking.some((b) => r.endsWith(`[fp \`${b.fp}\`]`));
	const gateLines = [
		...(s.gate.blocking.length
			? [`- ${s.gate.blocking.length} blocking finding(s), listed under Fix before merge.`]
			: []),
		...s.gate.reasons.filter((r) => !findingReason(r)).map((r) => `- ${clean(r)}`),
	];
	if (gateLines.length) head.push("", ...gateLines);
	if (s.gate.waived.length)
		head.push("", "**Waivers**", ...s.gate.waived.map((w) => `- \`${w.fp}\` waived by @${w.by}: ${clean(w.reason)}`));

	// coverage: anything a reviewer was meant to read and didn't (a failed stage, part or chunk, a provider or spend
	// limit) is named here, never silent. Excluded and generated files are skipped on purpose (listed in the telemetry).
	const coverage: string[] = [];
	if (s.ai.status === "failed") coverage.push(`the AI review failed${s.ai.detail ? ` (${clean(s.ai.detail)})` : ""}`);
	// what a stage should have read and didn't, from the review plan: grouped by stage, names capped (the full list
	// is in the check run)
	const gapLines = gapSummary(s.gaps ?? []);
	coverage.push(...gapLines.short);
	if (d && (d.verifyStatus === "failed" || d.verifyStatus === "partial"))
		coverage.push(`Opus verifier ${d.verifyStatus}: ${clean(d.verifyDetail ?? "")}`);
	if (d?.unanswered)
		coverage.push(`${d.unanswered} claim(s) the Opus verifier didn't answer (listed in the check run)`);
	if (s.checks?.failed.length)
		coverage.push(`focused check(s) that didn't complete: ${s.checks.failed.map(clean).join(", ")}`);
	if (s.design?.status === "failed" && !s.gaps?.some((g) => g.stage === "design review"))
		coverage.push(`design review failed${s.design.detail ? `: ${clean(s.design.detail)}` : ""}`);
	const warnings: string[] = [];
	const sizeLine = s.size ? renderSize(s.size) : undefined;
	if (sizeLine) warnings.push(sizeLine);
	if (coverage.length) warnings.push(`> ⚠️ **Not fully reviewed:** ${coverage.join("; ")}`);
	if (d?.consolidateFailed)
		warnings.push(`> ⚠️ Opus consolidation failed; findings placed by severity: ${clean(d.consolidateFailed)}`);
	// a failed focused check is named by the coverage line (and a blocking one by the gate)
	if (s.stackNudge) warnings.push(`> 💡 ${clean(s.stackNudge)}`);
	if (s.configErrors?.length)
		warnings.push(
			"",
			"**Config problems (base branch)**",
			...s.configErrors.slice(0, 10).map((e) => `- ${clean(e)}`),
			...(s.configErrors.length > 10 ? [`- …+${s.configErrors.length - 10} more`] : []),
		);

	const scanRole = (sc: ScanResult) =>
		!sc.security ? "advisory" : sc.scanner === "opengrep" ? "blocks merge (curated rules)" : "blocks merge";
	const scanners = [
		"### Scanners",
		"| scanner | role | result | findings | time |",
		"|---|---|---|---|---|",
		...s.scans.map((sc) => {
			const icon = sc.completion === "ok" ? "✅" : sc.completion === "skipped" ? "➖" : "❌";
			const detail = sc.detail && sc.completion !== "ok" ? ` (${clean(sc.detail.slice(0, 120))})` : "";
			return `| ${sc.scanner} | ${scanRole(sc)} | ${icon} ${sc.completion}${detail} | ${sc.findings.length} | ${(sc.durationMs / 1000).toFixed(1)}s |`;
		}),
	];

	// pipeline telemetry: operator data, folded
	const ran: string[] = [];
	ran.push(
		`- AI review: ${
			s.ai.status === "done"
				? `${s.ai.reviewers ?? 0} reviewer(s), ${s.ai.findings ?? 0} finding(s)`
				: s.ai.status === "disabled"
					? "disabled for this PR (bot author or repo config)"
					: s.ai.status
		}`,
	);
	if (s.areas?.length)
		ran.push(
			`- Large PR: reviewed in ${s.areas.length} areas (${s.areas.map((a) => `${code(a.name)} ${a.files} files ~${a.lines} lines`).join(", ")}).`,
		);
	if (s.skippedFiles?.length) {
		const shown = s.skippedFiles.slice(0, 50).map((f) => `  - ${code(f)}`);
		const more = s.skippedFiles.length > 50 ? [`  - …+${s.skippedFiles.length - 50} more`] : [];
		ran.push(
			`- Not AI-reviewed: ${s.skippedFiles.length} generated, lock, build or excluded file(s), skipped on purpose`,
			...shown,
			...more,
		);
	}
	if (d?.claims)
		ran.push(
			`- Opus checked ${d.claims} claim(s) from OCR, checks and linters against the code: ${d.confirmed} confirmed, ${d.unverified} unverified, ${d.refutedCount} refuted with quotes.`,
		);
	if (d && (d.hunted || d.huntOverlap))
		ran.push(
			`- Opus independent review${d.huntAreas ? ` (${d.huntAreas} areas${d.huntUnits && d.huntUnits > d.huntAreas ? `, ${d.huntUnits} units` : ""})` : ""}: ${d.hunted} finding(s), ${d.huntOverlap} also reported by OCR.${d.slicesCut ? ` ${d.slicesCut} interface list(s) were cut at their size limit; the rest were named for the reviewer to grep.` : ""}`,
		);
	if (d?.merged) ran.push(`- ${d.merged} duplicate finding(s) merged across reviewers.`);
	if (s.checks?.ran.length) ran.push(`- Focused checks: ${s.checks.ran.map((c) => `✅ ${clean(c)}`).join(", ")}`);
	if (s.design?.status === "degraded" && s.design.detail)
		ran.push(`- Design review degraded: ${clean(s.design.detail)}`);
	if (s.ocrNotes?.length)
		ran.push(
			`- OCR skipped ${s.ocrNotes.length} file(s) the Opus hunter read: ${s.ocrNotes
				.slice(0, 5)
				.map((n) => `${code(n.path)} (${clean(n.reason)})`)
				.join(", ")}${s.ocrNotes.length > 5 ? `, +${s.ocrNotes.length - 5} more` : ""}.`,
		);
	ran.push(
		coverage.length
			? `- Coverage: not fully reviewed:\n${coverage.map((c) => `  - ${c}`).join("\n")}`
			: "- Coverage: every reviewable changed line was read by the reviewers that ran.",
	);
	ran.push(`- ${s.posted} new inline comment(s) this run.`);
	if (s.recheck && (s.recheck.checked > 0 || s.recheck.status === "failed")) {
		ran.push(
			`- Open-finding recheck: checked ${s.recheck.checked}, fixed ${s.recheck.fixed}, still open ${s.recheck.stillOpen}${s.recheck.detail ? ` (${clean(s.recheck.detail)})` : ""}.`,
		);
	}
	if (s.describe) {
		ran.push(
			`- PR overview narrator (${s.describe.mode ?? "full"}): ${s.describe.status}${s.describe.detail ? ` (${clean(s.describe.detail)})` : ""}.`,
		);
	}
	if (s.threadsUnavailable) {
		ran.push("- Note: could not read PR review threads; thread resolutions treated conservatively as open.");
	}
	if (s.cost)
		ran.push(
			`- Cost: ${s.cost.tokens.toLocaleString()} tokens${s.cost.usd >= 0.01 ? ` · ~$${s.cost.usd.toFixed(2)} billed to API keys (all models)` : ""} · ${s.cost.models.join(", ")}${s.cost.fallbackUsed ? " · ⚠️ API-key fallback used" : ""}`,
		);
	const telemetry = ["<details><summary>How this review ran</summary>", "", ...ran, "", "</details>"];
	const footer = [
		`<sub>Reviewed: ${s.reviewedShas.map((x) => `\`${x.slice(0, 7)}\``).join(" → ")} · run ${s.runId}</sub>`,
		runMarker(s.runId),
	];

	// --- lists, filled against what is left of the budget, in priority order (each cut only between rows)
	const fixedLen = [...head, ...warnings, ...scanners, ...telemetry, ...footer].join("\n").length;
	let budget = MAX_SUMMARY - fixedLen - 1000; // the count line and section headings
	const check: CheckSection[] = [];
	if (gapLines.full.length)
		check.push({ title: "Not fully reviewed", count: gapLines.full.length, units: gapLines.full, weight: 4 });

	// fix before merge: findings with a live inline comment, would-be-inline ones that couldn't be anchored, and
	// blocking ones (the summary is rebuilt every run, so this comes from the ledger)
	const blocking = new Set(s.gate.blocking.map((b) => b.fp));
	const stillOpenAtHead = (e: LedgerEntry) => e.recheck?.sha === s.headSha && e.recheck.status === "confirmed";
	const resolved = (e: LedgerEntry) =>
		e.commentId !== null &&
		!blocking.has(e.fp) &&
		!!s.resolvedComments?.has(e.commentId) &&
		(!!s.writerResolvedComments?.has(e.commentId) || !stillOpenAtHead(e));
	const resolvedCount = s.openEntries.filter((e) => (countsTowardMerge(e) || blocking.has(e.fp)) && resolved(e)).length;
	// exactly what Merge Confidence counts, so the list and the score agree (a low's inline comment isn't listed here)
	const listed = s.confidence
		? new Set(s.confidence.counted.filter((c) => c.weight > 0).map((c) => c.fp))
		: new Set(s.openEntries.filter(countsTowardMerge).map((e) => e.fp));
	const fix = s.openEntries
		.filter((e) => (listed.has(e.fp) || blocking.has(e.fp)) && !resolved(e))
		.sort(
			(a, b) =>
				Number(blocking.has(b.fp)) - Number(blocking.has(a.fp)) ||
				rank(b.severity) - rank(a.severity) ||
				a.path.localeCompare(b.path) ||
				a.startLine - b.startLine,
		);
	const fixRow = (e: LedgerEntry) => {
		const at = `${e.path}:${e.startLine}`;
		const where = e.commentId !== null ? `[${code(at)}](${prUrl}#discussion_r${e.commentId})` : code(at);
		const still = stillOpenAtHead(e) && !s.writerResolvedComments?.has(e.commentId ?? -1) ? " · still present" : "";
		const unverified = e.verify === "unverified" && !e.deterministic ? " · not verified" : "";
		return `- ${blocking.has(e.fp) ? "⛔ " : ""}${ICON[e.severity] ?? ""} **${clean(e.title)}** · ${where} · ${originShort(e.origin)}${unverified}${still}`;
	};
	const fixFit = fitRows(fix, FIX_ROWS, budget, (xs, more) =>
		[...xs.map(fixRow), ...(more ? [MORE(more)] : [])].join("\n"),
	);
	budget -= fixFit.text.length;
	if (fix.length > fixFit.shown)
		check.push({
			title: "Fix before merge: the rest",
			count: fix.length - fixFit.shown,
			units: fix.slice(fixFit.shown).map(fixRow),
			weight: 5,
		});

	// choose the most important rows first, then group the chosen ones by file for display
	// a low with a comment (or in the summary) is never scored, so it isn't under "Fix before merge": it's listed here
	const lowShown: FunnelRow[] = s.openEntries
		.filter(
			(e) => (e.commentId !== null || e.inSummary) && !countsTowardMerge(e) && !blocking.has(e.fp) && !resolved(e),
		)
		.map((e) => ({
			title: e.title,
			path: e.path,
			line: e.startLine,
			severity: e.severity,
			source: originShort(e.origin),
			...(e.verify === "confirmed" ? { verified: true } : {}),
			note: "not scored",
		}));
	const worth = byImportance([...(d?.review ?? []), ...lowShown]);
	const worthFit = fitRows(worth, WORTH_ROWS, budget, (xs, more) =>
		[...groupedLines(byFile(xs)), ...(more ? ["", MORE(more)] : [])].join("\n"),
	);
	budget -= worthFit.text.length;
	if (worth.length > worthFit.shown)
		check.push({
			title: "Worth a look: the rest",
			count: worth.length - worthFit.shown,
			units: groupedLines(byFile(worth.slice(worthFit.shown))),
			weight: 4,
		});
	if (d?.minor.length)
		check.push({
			title: "Minor and unverified",
			count: d.minor.length,
			units: groupedLines(byFile(byImportance(d.minor))),
			weight: 3,
		});
	if (d?.unchecked.length)
		check.push({
			title: "Not checked by the verifier",
			count: d.unchecked.length,
			units: byImportance(d.unchecked).map(
				(r) => `- ${ICON[r.severity] ?? ""} ${code(`${r.path}:${r.line}`)} · ${r.source} said: “${clean(r.title)}”`,
			),
			weight: 3,
		});
	if (d?.refuted.length)
		check.push({
			title: "Refuted by Opus",
			count: d.refuted.length,
			units: byFile(d.refuted).map(
				(r) => `- **${clean(r.title)}** · ${code(`${r.path}:${r.line}`)} · ${r.source} · ${clean(r.note ?? "refuted")}`,
			),
			weight: 2,
		});
	if (s.confidence && s.showConfidence !== false) {
		const c = s.confidence;
		const confUnits: string[] = [
			`- Band: **${c.band}/5** (${clean(c.headline)})${c.cappedByCoverage ? ` — raw ${c.rawBand}/5, capped at 3 by coverage` : ""}`,
			`- Weights: critical=${c.weights.critical}, high=${c.weights.high}, medium=${c.weights.medium}`,
			`- Coverage: ${c.coverage.full ? "full" : `incomplete (${clean(c.coverage.reasons.join("; "))})`}`,
			...c.counted.map(
				(f) =>
					`- ${ICON[f.severity] ?? ""} **${clean(f.title)}** · ${code(`${f.path}:${f.startLine}`)} · v=${f.v}, c=${f.c} (${f.clearance}), weight=${f.weight}`,
			),
			...(s.humanTriggers ?? []).map((t) =>
				t.paths.length > 0
					? `- Human review trigger (${t.label}): ${t.paths.slice(0, 8).map(code).join(", ")}${t.paths.length > 8 ? `, +${t.paths.length - 8} more` : ""}`
					: `- Human review trigger (${t.label}): ${clean(t.detail ?? "")}`,
			),
		];
		check.push({ title: "Merge confidence", count: c.counted.length, units: confUnits, weight: 4 });
	}

	let design: string[] = [];
	if (s.design) {
		design = ["### Design"];
		if (s.design.status === "done" || s.design.status === "degraded") {
			if (s.design.status === "degraded") design.push(`> ⚠️ degraded sweep: ${clean(s.design.detail ?? "partial")}`);
			const md = clean(s.design.markdown ?? "_no findings_");
			if (md.length + 200 <= budget) {
				design.push(md);
				budget -= md.length + 200;
			} else {
				design.push("The design findings are too long for this comment; they are in the check run.");
				// counted in findings (one folded line each), cut only between blocks
				const units = blockUnits(md).filter((u) => u.trim() !== "");
				const findings = (md.match(/<details><summary>\[/g) ?? []).length;
				check.push({ title: "Design findings", count: findings || units.length, units, weight: 2 });
			}
		} else design.push(`${s.design.status}${s.design.detail ? `: ${clean(s.design.detail)}` : ""}`);
	}

	const fixedList = (title: string, icon: string, es: readonly LedgerEntry[]) => {
		if (!es.length) return [];
		const row = (e: LedgerEntry) => `- ${icon} ${clean(e.title)} (${code(e.path)})`;
		const f = fitRows(es, FIXED_ROWS, budget, (xs, more) => [...xs.map(row), ...(more ? [MORE(more)] : [])].join("\n"));
		budget -= f.text.length;
		if (es.length > f.shown)
			check.push({
				title: `${title}: the rest`,
				count: es.length - f.shown,
				units: es.slice(f.shown).map(row),
				weight: 1,
			});
		return ["", `### ${title}`, f.text];
	};
	const fixedNow = fixedList("Fixed since last review", "✅", s.fixedNow);
	const possibly = fixedList("Possibly fixed (please confirm)", "❔", s.possiblyFixed);

	const inCheck =
		(d ? d.minor.length + d.unchecked.length + d.refuted.length : 0) +
		(fix.length - fixFit.shown) +
		(worth.length - worthFit.shown);
	const counts = `**${fix.length} to fix before merge** · ${worth.length} worth a look${inCheck ? ` · ${inCheck} more in the check run` : ""}`;

	const out = [...head];
	if (warnings.length) out.push("", ...warnings);
	out.push("", counts);
	if (fix.length) out.push("", `### Fix before merge (${fix.length})`, fixFit.text);
	if (resolvedCount) out.push("", `<sub>${resolvedCount} finding(s) whose thread you resolved are not listed.</sub>`);
	if (worth.length)
		out.push("", `<details><summary>Worth a look (${worth.length})</summary>`, "", worthFit.text, "", "</details>");
	if (design.length) out.push("", ...design);
	out.push(...fixedNow, ...possibly, "", ...scanners, "", ...telemetry, "", ...footer);
	// rows were cleaned one by one; this is the backstop over the whole body
	let summary = redactSecrets(out.join("\n"));
	if (summary.length > MAX_SUMMARY + 4000) {
		// never expected (the lists are budgeted): cut at a line, keep the run marker
		const cut = summary.lastIndexOf("\n", MAX_SUMMARY);
		summary = `${summary.slice(0, cut)}\n\n…truncated, see the Bumblebee check run.\n${runMarker(s.runId)}`;
	}
	// the check run's text field holds 65 535 characters; leave room for the scanner lines and redaction
	return { summary, checkText: redactSecrets(fitSections(check, CHECK_BUDGET)) };
}

export function renderCheck(
	gate: GateResult,
	scans: readonly ScanResult[],
	checkText: string,
): { title: string; summary: string; text: string } {
	const title =
		gate.conclusion === "failure"
			? `Blocked: ${gate.blocking.length} finding(s), ${gate.incomplete.length} incomplete scanner(s)`
			: gate.conclusion === "success"
				? "No blocking findings"
				: "Neutral";
	const summary = cap(
		redactSecrets([`Policy \`${POLICY_VERSION}\``, "", ...gate.reasons.map((r) => `- ${r}`)].join("\n")),
	);
	const role = (s: ScanResult) => (s.security ? "blocking" : "advisory");
	const text = cap(
		redactSecrets(
			[
				scans.map((s) => `- ${s.scanner} (${role(s)}): ${s.completion}, ${s.findings.length} finding(s)`).join("\n"),
				checkText,
			].join("\n\n"),
		),
	);
	return { title, summary, text };
}

/** Check Run fields hold 65 535 chars: cut at a line boundary and say how much was left out. */
function cap(text: string, max = 60_000): string {
	if (text.length <= max) return text;
	const cut = text.slice(0, text.lastIndexOf("\n", max - 200) + 1 || max - 200);
	const omitted = text.slice(cut.length).split("\n").filter(Boolean).length;
	return `${cut}\n…${omitted} more line(s) omitted (output limit).`;
}

export type DescriptionRenderInput = {
	runId: string;
	headSha: string;
	pr: { owner: string; repo: string; number: number };
	summaryCommentId?: number;
	overview?: StoredOverview | null;
	overviewStale?: boolean;
	overviewSkippedReason?: string;
	openFixEntries?: readonly LedgerEntry[];
	humanTriggers: readonly HumanReviewTrigger[];
	humanReviewEnabled: boolean;
	diagramEnabled: boolean;
	confidence: ConfidenceResult;
	showConfidence: boolean;
};

/**
 * Render the bounded PR-description block (`<!-- bb:description:start -->` … `<!-- bb:description:end -->`),
 * returning both the full block and a progressive shrink callback for GitHub's 65k PR-body ceiling.
 */
export function renderDescription(input: DescriptionRenderInput): {
	block: string;
	shrink: (maxChars: number) => string | null;
} {
	const prUrl = `https://github.com/${input.pr.owner}/${input.pr.repo}/pull/${input.pr.number}`;
	const ov = input.overview;
	const linkSha = ov?.sha ?? input.headSha;
	const blobUrl = (path: string, startLine?: number, endLine?: number) => {
		const encoded = path.split("/").map(encodeURIComponent).join("/");
		const frag = startLine ? (endLine && endLine > startLine ? `#L${startLine}-L${endLine}` : `#L${startLine}`) : "";
		return `https://github.com/${input.pr.owner}/${input.pr.repo}/blob/${linkSha}/${encoded}${frag}`;
	};

	const headParts: string[] = ["### 🐝 Bumblebee Overview"];
	if (ov) headParts.push(`\`${CHANGE_LABEL[ov.changeType]}\``);
	if (input.showConfidence)
		headParts.push(`**Confidence: ${input.confidence.band}/5** ${CONF_ICON[input.confidence.band]}`);
	const topLine = headParts.join(" · ");

	const tldr = ov
		? `${sanitizeNarratorText(ov.tldr)}${input.overviewStale ? ` _(cached from \`${ov.sha.slice(0, 7)}\`)_` : ""}`
		: input.overviewSkippedReason
			? `_${clean(input.overviewSkippedReason)}._`
			: "";

	const userFlowLines: string[] = [];
	if (ov && ov.changeType !== "engineering" && ov.userFlow) {
		userFlowLines.push(
			"**User-facing change:**",
			`- **Before:** ${sanitizeNarratorText(ov.userFlow.before)}`,
			`- **After:** ${sanitizeNarratorText(ov.userFlow.after)}`,
			...(ov.userFlow.detail ? [`- ${sanitizeNarratorText(ov.userFlow.detail)}`] : []),
		);
	}

	const diagramLines: string[] = input.diagramEnabled && ov?.mermaid ? ["```mermaid", ov.mermaid, "```"] : [];

	const detLines: string[] = [];
	const aiHumanLines: string[] = [];
	if (input.humanReviewEnabled) {
		for (const t of input.humanTriggers) {
			if (t.kind === "codeowners" && t.owners) {
				// owners from the base branch's CODEOWNERS are mentioned for real (they're asked to look); the topics come
				// from a model that read the PR, so they're sanitized (no mentions, links or markup of their own)
				const who = t.owners.map(ownerMention).join(" ");
				const topics = t.topics?.length ? t.topics : [`${t.paths.length} file(s)`];
				const more = topics.length > 6 ? `, +${topics.length - 6} more` : "";
				detLines.push(`- **Code owners** ${who}: ${plainText(topics.slice(0, 6).join(", "))}${more}`);
				continue;
			}
			if (t.paths.length === 0) {
				detLines.push(`- **${t.label}:** ${clean(t.detail ?? "")}`);
			} else {
				const shown = t.paths.slice(0, 5).map(code).join(", ");
				const more = t.paths.length > 5 ? `, +${t.paths.length - 5} more` : "";
				detLines.push(`- **${t.label}:** ${shown}${more}`);
			}
		}
		const openFixes = input.openFixEntries ?? [];
		for (const h of ov?.humanReview ?? []) {
			const overlapsFix =
				h.startLine === undefined
					? openFixes.some((e) => e.path === h.path)
					: openFixes.some(
							(e) =>
								e.path === h.path &&
								e.startLine <= (h.endLine ?? h.startLine ?? e.startLine) + 3 &&
								(h.startLine ?? 0) <= e.endLine + 3,
						);
			if (overlapsFix) continue;
			const loc = h.startLine
				? h.endLine && h.endLine > h.startLine
					? `${h.path}:${h.startLine}-${h.endLine}`
					: `${h.path}:${h.startLine}`
				: h.path;
			aiHumanLines.push(
				`- [${code(loc)}](${blobUrl(h.path, h.startLine, h.endLine)}) — ${sanitizeNarratorText(h.why)}`,
			);
		}
	}

	const verdictLines: string[] = [];
	if (input.showConfidence) {
		const c = input.confidence;
		const commentLink = input.summaryCommentId
			? ` (see [Bumblebee review](${prUrl}#issuecomment-${input.summaryCommentId}))`
			: "";
		verdictLines.push(
			"---",
			`## **${CONF_ICON[c.band]} Merge Confidence: ${c.band} / 5 — ${clean(c.headline)}**`,
			`> ${clean(c.reason)}${commentLink}.${c.raise ? ` ${clean(c.raise)}` : ""}`,
		);
	}

	const footerLines = [
		`<sub>head \`${input.headSha.slice(0, 7)}\` · updated by Bumblebee</sub>`,
		runMarker(input.runId),
		DESCRIPTION_END,
	];

	const build = (opts: {
		tldr: boolean;
		userFlow: boolean;
		diagram: boolean;
		detHuman: boolean;
		aiHuman: boolean;
	}): string => {
		const sections: string[][] = [[DESCRIPTION_START, "---", topLine]];
		if (opts.tldr && tldr) sections.push([tldr]);
		if (opts.userFlow && userFlowLines.length) sections.push(userFlowLines);
		if (opts.diagram && diagramLines.length) sections.push(diagramLines);
		const hr = [...(opts.detHuman ? detLines : []), ...(opts.aiHuman ? aiHumanLines : [])];
		if (hr.length) sections.push(["#### 👀 Needs human review", ...hr]);
		if (verdictLines.length) sections.push(verdictLines);
		sections.push(footerLines);
		return redactSecrets(sections.map((s) => s.join("\n")).join("\n\n"));
	};

	const full = build({ tldr: true, userFlow: true, diagram: true, detHuman: true, aiHuman: true });
	const shrink = (maxChars: number): string | null => {
		if (full.length <= maxChars) return full;
		const variants = [
			{ tldr: true, userFlow: true, diagram: false, detHuman: true, aiHuman: true },
			{ tldr: true, userFlow: true, diagram: false, detHuman: true, aiHuman: false },
			{ tldr: true, userFlow: false, diagram: false, detHuman: true, aiHuman: false },
			{ tldr: false, userFlow: false, diagram: false, detHuman: false, aiHuman: false },
		];
		for (const v of variants) {
			const candidate = build(v);
			if (candidate.length <= maxChars) return candidate;
		}
		return null;
	};
	return { block: full, shrink };
}
