/**
 * The design section of the summary, built from whole findings: at most `cap` across every review area (a big PR is
 * reviewed in several areas, each allowed 7), and a size budget met by dropping whole findings, never by slicing the
 * markdown mid-finding.
 */

import { must } from "../../core/must.ts";

/** One structured finding as the design reviewer submits it (submit_design). */
export type DesignFinding = {
	lens: string;
	path: string;
	line: number;
	title: string;
	principle: string;
	refactoring: string;
	cost: "small" | "medium" | "large";
};

export type AreaReport = { name: string; report: string; findings: readonly DesignFinding[] };

export type ComposedDesign = {
	/** Markdown for the summary; empty when there is nothing to show. */
	markdown: string;
	/** The findings kept, in area order (what becomes `Finding`s). */
	kept: { area: string; finding: DesignFinding }[];
	/** Findings left out (over the cap or the budget, or report sections with no structured finding). */
	omitted: number;
};

const escapeHtml = (t: string) =>
	t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\s+/g, " ");

const COST_RANK: Record<DesignFinding["cost"], number> = { small: 0, medium: 1, large: 2 };
const PREAMBLE_MAX = 600;

/** The report's text before its first finding, and one section per finding (each starts `### [lens] path:Lline`). */
export function splitReport(report: string): { preamble: string; sections: string[] } {
	const starts = [...report.matchAll(/^### \[/gm)].map((m) => m.index);
	if (starts.length === 0) return { preamble: report.trim(), sections: [] };
	return {
		preamble: report.slice(0, starts[0]).trim(),
		sections: starts.map((s, i) => report.slice(s, starts[i + 1] ?? report.length).trim()),
	};
}

/** Cut at a paragraph (else line, else word) boundary under `max`, closing an open code fence. */
function shorten(text: string, max: number): string {
	if (text.length <= max) return text;
	const room = Math.max(0, max - 40);
	// the latest boundary that keeps at least half the room: a paragraph, else a line, else a word
	let cut = text.lastIndexOf("\n\n", room);
	if (cut < room / 2) cut = text.lastIndexOf("\n", room);
	if (cut < room / 2) cut = text.lastIndexOf(" ", room);
	if (cut < room / 2) cut = room;
	let out = text.slice(0, cut).trimEnd();
	if ((out.match(/^```/gm) ?? []).length % 2 === 1) out += "\n```";
	return `${out}\n\n_(shortened)_`;
}

const fallbackSection = (f: DesignFinding) =>
	`### [${f.lens}] ${f.path}:L${f.line}\n\n**What:** ${f.title}\n**Principle:** ${f.principle}\n**Refactoring:** ${f.refactoring}\n**Cost:** ${f.cost}`;

/** Pair each structured finding with its report section: by position when the counts match, else by its heading. */
function pairSections(findings: readonly DesignFinding[], sections: readonly string[]): (string | undefined)[] {
	const heads = sections.map((s) => s.split("\n", 1)[0] ?? "");
	const lineOf = (h: string) => Number(/:L(\d+)/.exec(h)?.[1] ?? Number.NaN);
	const used = new Set<number>();
	const out: (string | undefined)[] = findings.map(() => undefined);
	const pair = (fi: number, j: number) => {
		out[fi] = sections[j];
		used.add(j);
	};
	// 1. by position, when the counts match and the heading names the finding's file
	if (findings.length === sections.length) {
		for (const [fi, f] of findings.entries()) {
			const head = heads[fi];
			if (head?.includes(f.path)) pair(fi, fi);
		}
	}
	// 2. the heading names the finding's file and line
	for (const [fi, f] of findings.entries()) {
		if (out[fi] !== undefined) continue;
		const j = heads.findIndex((h, k) => !used.has(k) && h.includes(f.path) && lineOf(h) === f.line);
		if (j >= 0) pair(fi, j);
	}
	// 3. the heading names the finding's file: the unused one whose line is closest
	for (const [fi, f] of findings.entries()) {
		if (out[fi] !== undefined) continue;
		let best = -1;
		let bestDist = Number.POSITIVE_INFINITY;
		for (const [k, h] of heads.entries()) {
			if (used.has(k) || !h.includes(f.path)) continue;
			const d = Math.abs((lineOf(h) || 0) - f.line);
			if (best < 0 || d < bestDist) {
				best = k;
				bestDist = d;
			}
		}
		if (best >= 0) pair(fi, best);
	}
	return out;
}

export function composeDesign(
	areas: readonly AreaReport[],
	opts: { multiArea: boolean; cap?: number; budget?: number },
): ComposedDesign {
	const cap = opts.cap ?? 7;
	const budget = opts.budget ?? 20_000;
	const split = areas.map((a) => splitReport(a.report));
	type Candidate = { ai: number; fi: number; finding: DesignFinding; text: string };
	const candidates: Candidate[] = [];
	let unpaired = 0;
	for (const [ai, a] of areas.entries()) {
		const areaSplit = must(split[ai], `missing split for area ${ai}`);
		const paired = pairSections(a.findings, areaSplit.sections);
		unpaired += Math.max(0, areaSplit.sections.length - paired.filter(Boolean).length);
		for (const [fi, f] of a.findings.entries())
			candidates.push({ ai, fi, finding: f, text: paired[fi] ?? fallbackSection(f) });
	}
	// each area's own ranking first (the reviewer orders by impact), then the cheaper refactor, then area order: the
	// cap spreads across areas and never drops an area's top finding for another area's minor one
	candidates.sort((x, y) => x.fi - y.fi || COST_RANK[x.finding.cost] - COST_RANK[y.finding.cost] || x.ai - y.ai);
	const kept = candidates.slice(0, cap);
	let omitted = candidates.length - kept.length + unpaired;

	const areaName = (ai: number) => must(areas[ai], `missing area ${ai}`).name;
	const header = (ai: number, body: string) => (opts.multiArea ? `#### Area: ${areaName(ai)}\n\n${body}` : body);
	// one line per finding, its full section folded (blank lines around the body so GitHub renders its markdown)
	const fold = (summary: string, body: string) =>
		`<details><summary>${escapeHtml(summary)}</summary>\n\n${body}\n\n</details>`;
	const oneLine = (f: DesignFinding) => `[${f.lens}] ${f.title} · ${f.path}:L${f.line} · ${f.cost}`;
	const build = (ks: readonly Candidate[]) => {
		const parts: string[] = [];
		for (const ai of areas.keys()) {
			const mine = ks.filter((k) => k.ai === ai).sort((x, y) => x.fi - y.fi);
			if (mine.length === 0) continue;
			const pre = shorten(must(split[ai], `missing split for area ${ai}`).preamble, PREAMBLE_MAX);
			const body = [pre ? fold("Reviewer's overview", pre) : "", ...mine.map((k) => fold(oneLine(k.finding), k.text))];
			parts.push(header(ai, body.filter(Boolean).join("\n")));
		}
		return parts.join("\n\n");
	};
	const note = (n: number) => (n > 0 ? `\n\n_${n} more design finding(s) omitted._` : "");

	if (kept.length === 0) {
		// nothing to report: the reviewers' verdicts ("clean", or a degraded-sweep note)
		const verdicts = split
			.map((s, ai) => (s.preamble ? header(ai, shorten(s.preamble, PREAMBLE_MAX)) : ""))
			.filter(Boolean)
			.join("\n\n");
		return { markdown: shorten(verdicts + note(omitted), budget), kept: [], omitted };
	}
	// over budget: drop the lowest-ranked whole finding until it fits; a single finding too big alone is shortened
	while (kept.length > 1 && build(kept).length + note(omitted).length > budget) {
		kept.pop();
		omitted++;
	}
	if (build(kept).length + note(omitted).length > budget) {
		const only = must(kept[0], "kept must be non-empty");
		const rest = build([{ ...only, text: "" }]).length + note(omitted).length;
		kept[0] = { ...only, text: shorten(only.text, Math.max(200, budget - rest)) };
	}
	return {
		markdown: build(kept) + note(omitted),
		kept: kept
			.slice()
			.sort((x, y) => x.ai - y.ai || x.fi - y.fi)
			.map((k) => ({ area: areaName(k.ai), finding: k.finding })),
		omitted,
	};
}
