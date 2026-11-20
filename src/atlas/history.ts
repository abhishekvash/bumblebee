/**
 * Atlas, part 1: review history derived from the bb.ledger docs (no LLM).
 *   - per path: findings by origin/category, suppressed (false-positive) rate, open/fixed counts → hotspots
 *   - per rule/check/scanner: hits and dismissal rate → tuning signal ("this check is noisy")
 * Shown as context to reviewers; NEVER used to escalate review depth (that would make hot paths hotter).
 */
import type { LedgerEntry } from "../durable/docs.ts";

export type PathStats = {
	path: string;
	total: number;
	open: number;
	fixed: number;
	suppressed: number;
	waived: number;
	categories: Record<string, number>;
};
export type RuleStats = {
	origin: string;
	rule: string;
	total: number;
	suppressed: number;
	/** Waived findings stood (they just do not block): counted apart from false-positive suppressions. */
	waived: number;
	fixed: number;
	dismissalRate: number;
};
export type History = {
	prs: number;
	findings: number;
	paths: PathStats[];
	rules: RuleStats[];
	noisyRules: RuleStats[];
};

/** `ledgers`: one entries map per PR of the repo. */
export function deriveHistory(ledgers: readonly Readonly<Record<string, LedgerEntry>>[]): History {
	const paths = new Map<string, PathStats>();
	const rules = new Map<string, RuleStats>();
	let findings = 0;
	for (const l of ledgers) {
		for (const e of Object.values(l)) {
			findings++;
			const p = paths.get(e.path) ?? {
				path: e.path,
				total: 0,
				open: 0,
				fixed: 0,
				suppressed: 0,
				waived: 0,
				categories: {},
			};
			p.total++;
			if (e.status === "open" || e.status === "unknown") p.open++;
			else if (e.status === "fixed") p.fixed++;
			else if (e.status === "suppressed") p.suppressed++;
			else if (e.status === "waived") p.waived++;
			const cat = e.origin.split(":")[0]!;
			p.categories[cat] = (p.categories[cat] ?? 0) + 1;
			paths.set(e.path, p);
			const k = `${e.origin}|${e.rule}`;
			const r = rules.get(k) ?? {
				origin: e.origin,
				rule: e.rule,
				total: 0,
				suppressed: 0,
				waived: 0,
				fixed: 0,
				dismissalRate: 0,
			};
			r.total++;
			if (e.status === "suppressed") r.suppressed++;
			else if (e.status === "waived") r.waived++;
			if (e.status === "fixed") r.fixed++;
			rules.set(k, r);
		}
	}
	const ruleList = [...rules.values()].map((r) => ({
		...r,
		dismissalRate: r.total ? +(r.suppressed / r.total).toFixed(2) : 0,
	}));
	return {
		prs: ledgers.length,
		findings,
		paths: [...paths.values()].sort((a, b) => b.total - a.total),
		rules: ruleList.sort((a, b) => b.total - a.total),
		noisyRules: ruleList.filter((r) => r.total >= 5 && r.suppressed * 2 >= r.total),
	};
}

/** Directory-level rollup (e.g. `src/billing/`), for "this area has had N findings" context lines. */
export function areaFor(path: string, depth = 2): string {
	const parts = path.split("/");
	return parts.length <= depth ? `${parts.slice(0, -1).join("/")}/` : `${parts.slice(0, depth).join("/")}/`;
}

/** Token-budgeted context lines for the changed paths (shown to reviewers as background). */
export function historyContext(h: History, changed: readonly string[], maxLines = 8): string {
	const areas = new Map<string, { total: number; fixed: number; cats: Record<string, number> }>();
	for (const p of h.paths) {
		const a = areaFor(p.path);
		const x = areas.get(a) ?? { total: 0, fixed: 0, cats: {} };
		x.total += p.total;
		x.fixed += p.fixed;
		for (const [c, n] of Object.entries(p.categories)) x.cats[c] = (x.cats[c] ?? 0) + n;
		areas.set(a, x);
	}
	const touched = [...new Set(changed.map((c) => areaFor(c)))];
	const lines = touched
		.map((a) => [a, areas.get(a)] as const)
		.filter(([, x]) => x && x.total >= 3)
		.sort((a, b) => b[1]!.total - a[1]!.total)
		.slice(0, maxLines)
		.map(
			([a, x]) =>
				`- \`${a}\`: ${x!.total} past finding(s) (${Object.entries(x!.cats)
					.map(([c, n]) => `${n} ${c}`)
					.join(", ")}), ${x!.fixed} fixed`,
		);
	return lines.length ? `Review history for the areas this PR touches (background only):\n${lines.join("\n")}` : "";
}
