/**
 * Structured diagram schema + deterministic Mermaid renderer.
 * Asking the model for nodes/edges instead of raw Mermaid guarantees valid GitHub Mermaid syntax (no reserved-word
 * node IDs like `end`, no unquoted special characters, no `%%{init}%%` directives, no broken subgraph blocks).
 */
import { arr, bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { z } from "zod";
import { sanitizeNarratorText } from "./markers.ts";

export type FlowchartNode = { readonly id: string; readonly label: string };
export type FlowchartGroup = { readonly label: string; readonly nodes: readonly FlowchartNode[] };
export type FlowchartEdge = { readonly from: string; readonly to: string; readonly label?: string };
export type FlowchartDiagram = {
	readonly kind: "flowchart";
	readonly direction: "LR" | "TD";
	readonly groups?: readonly FlowchartGroup[];
	readonly nodes?: readonly FlowchartNode[];
	readonly edges: readonly FlowchartEdge[];
};

export type SequenceParticipant = { readonly id: string; readonly label: string };
export type SequenceStep = {
	readonly from: string;
	readonly to: string;
	readonly label: string;
	readonly dashed?: boolean;
};
export type SequenceDiagram = {
	readonly kind: "sequence";
	readonly participants: readonly SequenceParticipant[];
	readonly steps: readonly SequenceStep[];
};

export type DiagramSpec = FlowchartDiagram | SequenceDiagram;

const FlowchartNodeZod = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
});
const FlowchartGroupZod = z.object({
	label: z.string().min(1),
	nodes: z.array(FlowchartNodeZod).min(1).max(8),
});
const FlowchartEdgeZod = z.object({
	from: z.string().min(1),
	to: z.string().min(1),
	label: z.string().optional(),
});
const FlowchartDiagramZod = z.object({
	kind: z.literal("flowchart"),
	direction: z.enum(["LR", "TD"]).default("LR"),
	groups: z.array(FlowchartGroupZod).max(4).optional(),
	nodes: z.array(FlowchartNodeZod).max(12).optional(),
	edges: z.array(FlowchartEdgeZod).min(1).max(18),
});

const SequenceParticipantZod = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
});
const SequenceStepZod = z.object({
	from: z.string().min(1),
	to: z.string().min(1),
	label: z.string().min(1),
	dashed: z.boolean().optional(),
});
const SequenceDiagramZod = z.object({
	kind: z.literal("sequence"),
	participants: z.array(SequenceParticipantZod).min(2).max(6),
	steps: z.array(SequenceStepZod).min(1).max(14),
});

export const DiagramSpecZod = z.discriminatedUnion("kind", [FlowchartDiagramZod, SequenceDiagramZod]);

export const diagramSchema = union([
	obj({
		kind: lit("flowchart"),
		direction: opt(union([lit("LR"), lit("TD")])),
		groups: opt(
			arr(
				obj({
					label: str(),
					nodes: arr(obj({ id: str(), label: str() })),
				}),
			),
		),
		nodes: opt(arr(obj({ id: str(), label: str() }))),
		edges: arr(obj({ from: str(), to: str(), label: opt(str()) })),
	}),
	obj({
		kind: lit("sequence"),
		participants: arr(obj({ id: str(), label: str() })),
		steps: arr(obj({ from: str(), to: str(), label: str(), dashed: opt(bool()) })),
	}),
]);

export function normalizeDiagramSpec(raw: z.infer<typeof DiagramSpecZod>): DiagramSpec {
	if (raw.kind === "flowchart") {
		return {
			kind: "flowchart",
			direction: raw.direction,
			...(raw.groups
				? {
						groups: raw.groups.map((g) => ({
							label: g.label,
							nodes: g.nodes.map((n) => ({ id: n.id, label: n.label })),
						})),
					}
				: {}),
			...(raw.nodes ? { nodes: raw.nodes.map((n) => ({ id: n.id, label: n.label })) } : {}),
			edges: raw.edges.map((e) => ({
				from: e.from,
				to: e.to,
				...(e.label !== undefined ? { label: e.label } : {}),
			})),
		};
	}
	return {
		kind: "sequence",
		participants: raw.participants.map((p) => ({ id: p.id, label: p.label })),
		steps: raw.steps.map((s) => ({
			from: s.from,
			to: s.to,
			label: s.label,
			...(s.dashed !== undefined ? { dashed: s.dashed } : {}),
		})),
	};
}

export function parseDiagramSpec(raw: unknown): DiagramSpec | undefined {
	const parsed = DiagramSpecZod.safeParse(raw);
	return parsed.success ? normalizeDiagramSpec(parsed.data) : undefined;
}

const MAX_NODES = 12;
const MAX_EDGES = 18;
const MAX_PARTICIPANTS = 6;
const MAX_STEPS = 14;
const MAX_LINES = 35;
const MAX_CHARS = 2500;

/** Sanitize a diagram label so it cannot escape Mermaid quotes, inject directives (`%%{`), or leak fences. */
function safeLabel(raw: string, maxLen: number, plainSequence = false): string {
	let s = sanitizeNarratorText(raw)
		.replace(/[\r\n\t]+/g, " ")
		.replace(/%%\{[\s\S]*?\}%%/g, "")
		.replace(/%%\{?/g, "")
		.replace(/`+/g, "")
		.replace(/["<>]/g, "'")
		.replace(/\s+/g, " ")
		.trim();
	if (plainSequence)
		s = s
			.replace(/[;:{}]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
	if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
	return s || "step";
}

function renderFlowchart(spec: FlowchartDiagram): string | null {
	const idMap = new Map<string, string>();
	const register = (rawId: string): string | undefined => {
		const key = rawId.trim();
		if (!key) return undefined;
		const existing = idMap.get(key);
		if (existing) return existing;
		if (idMap.size >= MAX_NODES) return undefined;
		const safeId = `n${idMap.size}`;
		idMap.set(key, safeId);
		return safeId;
	};

	const lines: string[] = [`flowchart ${spec.direction}`];
	const renderedNodes = new Set<string>();

	for (const [gi, g] of (spec.groups ?? []).slice(0, 4).entries()) {
		const groupNodes: string[] = [];
		for (const n of g.nodes) {
			const sid = register(n.id);
			if (!sid || renderedNodes.has(sid)) continue;
			renderedNodes.add(sid);
			groupNodes.push(`    ${sid}["${safeLabel(n.label, 80)}"]`);
		}
		if (groupNodes.length === 0) continue;
		lines.push(`  subgraph g${gi}["${safeLabel(g.label, 60)}"]`);
		lines.push(...groupNodes);
		lines.push("  end");
	}

	for (const n of spec.nodes ?? []) {
		const sid = register(n.id);
		if (!sid || renderedNodes.has(sid)) continue;
		renderedNodes.add(sid);
		lines.push(`  ${sid}["${safeLabel(n.label, 80)}"]`);
	}

	if (idMap.size === 0) return null;

	let edgeCount = 0;
	for (const e of spec.edges) {
		if (edgeCount >= MAX_EDGES) break;
		const from = idMap.get(e.from.trim());
		const to = idMap.get(e.to.trim());
		if (!from || !to) continue;
		const label = e.label?.trim() ? safeLabel(e.label, 50) : "";
		lines.push(label ? `  ${from} -->|"${label}"| ${to}` : `  ${from} --> ${to}`);
		edgeCount++;
	}

	if (edgeCount === 0) return null;
	return lines.join("\n");
}

function renderSequence(spec: SequenceDiagram): string | null {
	const idMap = new Map<string, string>();
	const lines: string[] = ["sequenceDiagram"];

	for (const p of spec.participants.slice(0, MAX_PARTICIPANTS)) {
		const key = p.id.trim();
		if (!key || idMap.has(key)) continue;
		const sid = `p${idMap.size}`;
		idMap.set(key, sid);
		lines.push(`  participant ${sid} as ${safeLabel(p.label, 60, true)}`);
	}
	if (idMap.size < 2) return null;

	let stepCount = 0;
	for (const s of spec.steps) {
		if (stepCount >= MAX_STEPS) break;
		const from = idMap.get(s.from.trim());
		const to = idMap.get(s.to.trim());
		if (!from || !to) continue;
		const arrow = s.dashed ? "-->>" : "->>";
		lines.push(`  ${from}${arrow}${to}: ${safeLabel(s.label, 80, true)}`);
		stepCount++;
	}
	if (stepCount === 0) return null;
	return lines.join("\n");
}

/**
 * Render a validated structured `DiagramSpec` into GitHub-safe Mermaid syntax, or `null` if empty or over size bounds.
 */
export function renderMermaid(spec: DiagramSpec): string | null {
	const out = spec.kind === "flowchart" ? renderFlowchart(spec) : renderSequence(spec);
	if (!out) return null;
	if (out.length > MAX_CHARS) return null;
	if (out.split("\n").length > MAX_LINES) return null;
	if (/```|~~~|<!--/.test(out)) return null;
	return out;
}
