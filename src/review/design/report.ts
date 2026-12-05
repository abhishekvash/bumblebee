/**
 * Deterministic host renderer for v2 Holistic Design Review.
 *
 * Replaces freeform model-written markdown (`report`, `splitReport`, `pairSections`) and multi-area chunk
 * interleaving. Renders 0–5 verified architectural/design moves from structured data, enforcing size budgets
 * strictly by dropping whole moves (never slicing mid-move).
 */
import type { Evidence } from "../evidence.ts";

export const DESIGN_LENSES = ["boundaries", "depth", "seam", "composition", "reuse", "cohesion"] as const;
export type DesignLens = (typeof DESIGN_LENSES)[number];
export type DesignCost = "small" | "medium" | "large";

export type DesignMove = {
	readonly lens: DesignLens;
	readonly title: string;
	readonly at: Evidence;
	readonly neighbors: readonly Evidence[];
	readonly factIds: readonly string[];
	readonly consequence: string;
	readonly move: string;
	readonly sketch?: string;
	readonly principle: string;
	readonly refactoring: string;
	readonly cost: DesignCost;
};

export type RenderedDesign = {
	/** Markdown rendered into the summary `### Design` section. */
	readonly markdown: string;
	/** Moves kept within cap & character budget. */
	readonly kept: DesignMove[];
	/** Moves omitted due to cap or size budget. */
	readonly omitted: number;
};

const MAX_MOVES = 5;
const DEFAULT_BUDGET = 20_000;
const SKETCH_MAX_LINES = 12;

const escapeHtml = (t: string) =>
	t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\s+/g, " ");

const LENS_LABEL: Record<DesignLens, string> = {
	boundaries: "Boundaries",
	depth: "Depth",
	seam: "Seam",
	composition: "Composition",
	reuse: "Reuse",
	cohesion: "Cohesion",
};

/** Normalize arbitrary model lens text into one of the 6 canonical lenses. */
export function normalizeLens(raw: string): DesignLens {
	const s = raw.trim().toLowerCase();
	if (s.includes("boundar") || s.includes("arch") || s.includes("layer") || s.includes("depend")) return "boundaries";
	if (s.includes("depth") || s.includes("shallow") || s.includes("pass-through")) return "depth";
	if (s.includes("seam") || s.includes("adapter") || s.includes("port")) return "seam";
	if (s.includes("compos")) return "composition";
	if (s.includes("reuse") || s.includes("duplicat") || s.includes("converg")) return "reuse";
	if (s.includes("cohes") || s.includes("clump") || s.includes("envy") || s.includes("srp")) return "cohesion";
	return "boundaries";
}

/** Trim an optional interface-only sketch to at most `SKETCH_MAX_LINES` lines. */
export function trimSketch(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const cleaned = raw
		.replace(/^```[\w-]*\n?/, "")
		.replace(/\n?```\s*$/, "")
		.trim();
	if (!cleaned) return undefined;
	const lines = cleaned.split("\n");
	if (lines.length <= SKETCH_MAX_LINES) return cleaned;
	return [...lines.slice(0, SKETCH_MAX_LINES - 1), "// …"].join("\n");
}

function formatLocation(ev: Evidence): string {
	return ev.endLine > ev.startLine
		? `\`${ev.path}:L${ev.startLine}-${ev.endLine}\``
		: `\`${ev.path}:L${ev.startLine}\``;
}

function renderMoveBlock(m: DesignMove): string {
	const label = LENS_LABEL[m.lens];
	const summary = `[${label}] ${m.title} · ${m.at.path}:L${m.at.startLine} · ${m.cost}`;
	const neighborList = m.neighbors.map(formatLocation).join(", ");
	const factsLine = m.factIds.length > 0 ? ` (${m.factIds.join(", ")})` : "";
	const bodyLines = [
		`**Where:** ${formatLocation(m.at)} · **Neighbors:** ${neighborList}${factsLine}`,
		`**Consequence:** ${m.consequence.trim()}`,
		`**Move:** ${m.move.trim()}`,
		`**Principle:** ${m.principle.trim()} · **Refactoring:** ${m.refactoring.trim()} · **Cost:** ${m.cost}`,
	];
	const sketch = trimSketch(m.sketch);
	if (sketch) {
		bodyLines.push("", "```ts", sketch, "```");
	}
	return `<details><summary>${escapeHtml(summary)}</summary>\n\n${bodyLines.join("\n")}\n\n</details>`;
}

/** Trim prose at a sentence or word boundary under `max` (never cutting mid-word). */
function trimProse(text: string, max: number): string {
	if (text.length <= max) return text;
	const room = Math.max(0, max - 1);
	const dot = text.lastIndexOf(". ", room);
	if (dot >= room * 0.5) return text.slice(0, dot + 1);
	const space = text.lastIndexOf(" ", room);
	return `${text.slice(0, space > room * 0.5 ? space : room).trimEnd()}…`;
}

export function renderDesignReport(o: {
	readonly moves: readonly DesignMove[];
	readonly good?: string;
	readonly summary?: string;
	readonly degraded?: string;
	readonly cap?: number;
	readonly budget?: number;
}): RenderedDesign {
	const cap = o.cap ?? MAX_MOVES;
	const budget = o.budget ?? DEFAULT_BUDGET;
	const kept = o.moves.slice(0, cap);
	let omitted = Math.max(0, o.moves.length - kept.length);

	const overview = o.summary?.trim();
	const good = o.good?.trim();

	if (kept.length === 0) {
		if (o.degraded) {
			const lines = [
				`No verified structural moves found (incomplete sweep: ${o.degraded}).`,
				good ? `**Done well:** ${good}` : "",
			].filter(Boolean);
			return { markdown: lines.join("\n\n").slice(0, budget), kept: [], omitted };
		}
		const lines = [
			"Clean: architecture and module boundaries look sound.",
			good ? `**Done well:** ${good}` : "",
		].filter(Boolean);
		return { markdown: lines.join("\n\n").slice(0, budget), kept: [], omitted };
	}

	const build = (ms: readonly DesignMove[], omitCount: number) => {
		const parts: string[] = [];
		if (overview) parts.push(trimProse(overview, 900));
		for (const m of ms) parts.push(renderMoveBlock(m));
		if (omitCount > 0) parts.push(`_${omitCount} more design move(s) omitted._`);
		return parts.join("\n\n");
	};

	while (kept.length > 1 && build(kept, omitted).length > budget) {
		kept.pop();
		omitted++;
	}

	return {
		markdown: build(kept, omitted).slice(0, budget),
		kept,
		omitted,
	};
}
