/**
 * v2 Holistic Design & Architecture Review (1 architect session per PR):
 *   1. Host builds/loads base & head static import graphs (`src/index/imports.ts`) and computes `diffImportGraphs`.
 *   2. Host runs `triage()` (Gemini Decisions), overridden to `full` whenever `graphDiff.hasStructuralAnomaly`
 *      or architectural config/wiring files changed.
 *   3. Host refreshes the Gemini Embedding 2 mirror snapshot and builds the bounded Architectural Dossier
 *      (`src/review/design/dossier.ts`, <= 70k chars) with labeled fact IDs, base-branch charter, public contract
 *      delta, Channel-A overlay reuse clusters + parallel Decisions screening (revision-verified against `headSha`),
 *      and inline diff or Ranked Hotspot Reading Queue.
 *   4. Single holistic architect session (`role: "design"`, `maxTurns: 25`) inspects hotspots & neighbors via
 *      read-only `read_file` and returns 0–5 structured moves (lenient Zod schema).
 *   5. Host enforces strict `AND` grounding (`checkQuotes` on changed anchor `at` AND >=1 distinct `neighbor`),
 *      renders deterministic markdown (`src/review/design/report.ts`), and emits a deterministic structural facts
 *      fallback if the architect session fails.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import { z } from "zod";
import { errorMessage } from "../../core/errors.ts";
import type { Finding } from "../../core/finding.ts";
import { carriedSubagent, remember } from "../../durable/carry.ts";
import type { AnyRuntime } from "../../durable/util.ts";
import { git, isAncestor } from "../../git/workspace.ts";
import {
	buildSnapshot,
	DailyCallBudget,
	loadSnapshot,
	loadSnapshotMeta,
	type SearchIndex,
	snapshotAt,
	snapshotMatchesConfig,
} from "../../index/embed.ts";
import { diffImportGraphs, graphFor, isTestPath } from "../../index/imports.ts";
import { services } from "../../runtime.ts";
import { checkQuotes, type Evidence, EvidenceZod } from "../evidence.ts";
import type { Prepared } from "../pipeline.ts";
import { isSource } from "../plan.ts";
import { progressPlan } from "../progress.ts";
import { GeminiDecisions } from "./decisions.ts";
import { buildArchitecturalDossier, isConfigWiring, wholePrRenames } from "./dossier.ts";
import { type DesignMove, normalizeLens, renderDesignReport, trimSketch } from "./report.ts";

export const DESIGN_VERSION = 2;

const DIR = import.meta.dirname;
const MIN_ARCHITECT_TIMEOUT_MS = 10 * 60_000;

/** Lenient structured output schema (no hard `.max()` caps that discard valid moves; host slices & validates). */
const RawMoveSchema = z.object({
	lens: z.string(),
	title: z.string(),
	at: EvidenceZod,
	neighbors: z.array(EvidenceZod).default([]),
	factIds: z.array(z.string()).default([]),
	consequence: z.string(),
	move: z.string(),
	sketch: z.string().optional(),
	principle: z.string().default(""),
	refactoring: z.string().default(""),
	cost: z.enum(["small", "medium", "large"]).catch("medium"),
});

const RawHypothesisSchema = z.object({
	area: z.string(),
	verdict: z.string(),
	reason: z.string(),
});

const RawDesignOutputSchema = z.object({
	summary: z.string().optional(),
	good: z.string().optional(),
	moves: z.array(RawMoveSchema).default([]),
	hypotheses: z.array(RawHypothesisSchema).default([]),
});

type RawDesignOutput = z.infer<typeof RawDesignOutputSchema>;

const TriageSchema = z.object({
	tier: z.enum(["skip", "light", "full"]),
	structure: z.number().optional(),
	new_abstraction: z.number().optional(),
	touches_shared: z.number().optional(),
	reason: z.string().optional(),
});

export type DesignHypothesis = { area: string; verdict: string; reason: string };

export type DesignOutcome = {
	version?: number;
	status: "done" | "skipped" | "degraded" | "failed" | "disabled";
	markdown?: string;
	detail?: string;
	findings: Finding[];
	tokens?: number;
	hypotheses?: DesignHypothesis[];
};

const cleanPath = (p: string) => p.replace(/^\.?\/+/, "");

/** Whether `neighbor` is genuinely distinct from `anchor` (different file, or >5 lines away in the same file). */
function isDistinctNeighbor(anchor: Evidence, neighbor: Evidence): boolean {
	if (anchor.path !== neighbor.path) return true;
	const aLo = Math.min(anchor.startLine, anchor.endLine);
	const aHi = Math.max(anchor.startLine, anchor.endLine);
	const nLo = Math.min(neighbor.startLine, neighbor.endLine);
	const nHi = Math.max(neighbor.startLine, neighbor.endLine);
	return nHi + 5 < aLo || aHi + 5 < nLo;
}

async function finishedMemo<T>(
	runtime: AnyRuntime,
	key: string,
	schema: z.ZodType<T>,
	context: Context,
	fn: () => Promise<T>,
): Promise<T> {
	const memo = schema.safeParse(await runtime.memo(key, context));
	if (memo.success) return memo.data;
	const carried = schema.safeParse(carriedSubagent(runtime.taskId, key));
	const value = carried.success ? carried.data : await fn();
	const json = JSON.parse(JSON.stringify(value)) as JsonObject;
	await runtime.memo(key, json, context);
	await remember(runtime, key, json, context);
	return value;
}

export async function runDesignCheck(
	runtime: AnyRuntime,
	p: Prepared,
	pr: { readonly title: string; readonly body: string },
	context: Context,
): Promise<DesignOutcome> {
	if (!p.base.config.ai) {
		return { version: DESIGN_VERSION, status: "disabled", detail: "ai: false in repo config", findings: [] };
	}
	const s = services();
	const skippedSet = new Set(p.plan.skipped);
	const excludedSet = new Set(p.plan.excluded);
	const eligibleProd = p.changedPaths.filter(
		(f) => isSource(f) && !isTestPath(f) && !skippedSet.has(f) && !excludedSet.has(f),
	);
	const eligibleConfig = p.changedPaths.filter(
		(f) => isConfigWiring(f) && !isSource(f) && !skippedSet.has(f) && !excludedSet.has(f),
	);
	if (eligibleProd.length === 0 && eligibleConfig.length === 0) {
		return {
			version: DESIGN_VERSION,
			status: "skipped",
			detail: "no production source or wiring files changed",
			findings: [],
		};
	}

	const budget = s.geminiBudget ?? new DailyCallBudget(s.config.embed.dailyCalls);
	const consumeGemini = () => budget.consume(1);
	const decisions = new GeminiDecisions({
		...(s.config.embed.apiKey ? { apiKey: s.config.embed.apiKey } : {}),
		baseUrl: s.config.embed.baseUrl,
		model: s.config.embed.decisionModel,
		signal: runtime.signal,
		consumeCall: consumeGemini,
	});

	// 1 & 2. Run base/head import graphs, renames, and whole-PR triage in parallel.
	const skipHuge = p.plan.bigNonCode.length ? ["--", ...p.plan.bigNonCode.map((f) => `:(exclude,literal)${f}`)] : [];
	const [baseGraph, headGraph, renames, triage] = await Promise.all([
		graphFor(p.mirror, p.mergeBase, p.repo, s.config.paths.atlas).catch(() => undefined),
		graphFor(p.mirror, p.headSha, p.repo, s.config.paths.atlas).catch(() => undefined),
		wholePrRenames(p.mirror, p.mergeBase, p.headSha),
		(async () => {
			const [stat, hunks] = await Promise.all([
				git(p.mirror, ["diff", "--stat", `${p.mergeBase}..${p.headSha}`, ...skipHuge]),
				git(p.mirror, ["diff", "-U0", `${p.mergeBase}..${p.headSha}`, ...skipHuge]),
			]);
			const triageKey = `design-triage:${createHash("sha256").update(stat).update("\0").update(hunks).digest("hex").slice(0, 16)}`;
			return finishedMemo(runtime, triageKey, TriageSchema, context, async () =>
				TriageSchema.parse(await decisions.triage(stat, hunks)),
			);
		})(),
	]);
	const graphDiff = headGraph
		? diffImportGraphs(baseGraph, headGraph, {
				renamedFrom: renames,
				skipped: skippedSet,
				excluded: excludedSet,
				changedPaths: p.changedPaths,
			})
		: undefined;
	let effectiveTier = triage.tier;
	let triageOverrideNote = "";
	if (effectiveTier === "skip") {
		if (graphDiff?.hasStructuralAnomaly) {
			effectiveTier = "full";
			triageOverrideNote = "Triage returned skip, overridden to full by host import-graph structural anomaly.";
		} else if (eligibleConfig.length > 0) {
			effectiveTier = "light";
			triageOverrideNote = `Triage returned skip, overridden to light because config/wiring changed (${eligibleConfig.slice(0, 3).join(", ")}).`;
		} else {
			return {
				version: DESIGN_VERSION,
				status: "skipped",
				detail: `skipped by triage (structure ${triage.structure ?? "?"})`,
				findings: [],
			};
		}
	}

	// 3. Kick off Gemini Embedding 2 mirror snapshot refresh + PR-head overlay concurrently with Dossier sections 1–5.
	const snapshotDir = join(s.config.paths.index, p.repo.replace("/", "__"));
	const cacheDir = join(s.config.paths.index, "cache");
	const indexReadyP: Promise<{ index?: SearchIndex; degraded?: string }> = (async () => {
		let degraded: string | null = null;
		const existingSnap = await loadSnapshotMeta(snapshotDir).catch(() => undefined);
		const compatible = existingSnap !== undefined && snapshotMatchesConfig(existingSnap, s.config.embed);
		const current = compatible ? existingSnap.sha : "";
		const want = p.defaultSha;
		const needsBuild =
			want &&
			(!compatible ||
				(want !== current && (!current || (await isAncestor(p.mirror, current, want).catch(() => false)))));
		if (needsBuild) {
			if (!s.config.embed.apiKey) degraded = current ? null : "GEMINI_API_KEY not set";
			else {
				await buildSnapshot(p.mirror, want, snapshotDir, {
					cacheDir,
					config: s.config.embed,
					signal: runtime.signal,
					consumeCall: consumeGemini,
					forwardOnly: (cur) => isAncestor(p.mirror, cur, want).catch(() => false),
				}).catch((e: unknown) => {
					if (runtime.signal.aborted) throw e;
					degraded = `index ${current ? "refresh" : "build"} failed: ${errorMessage(e).slice(0, 200)}`;
				});
			}
		}
		try {
			const got = await snapshotAt(snapshotDir, p.mirror, p.headSha, {
				cacheDir,
				config: s.config.embed,
				signal: runtime.signal,
				consumeCall: consumeGemini,
			});
			return got
				? { index: got, ...(degraded ? { degraded } : {}) }
				: { degraded: degraded ?? "no similarity index for this repo yet" };
		} catch (e: unknown) {
			if (runtime.signal.aborted) throw e;
			const why = `index at PR head failed (${errorMessage(e).slice(0, 160)}); searched default branch`;
			const combined = [degraded, why].filter(Boolean).join("; ");
			const shared = await loadSnapshot(snapshotDir).catch(() => undefined);
			return shared && snapshotMatchesConfig(shared, s.config.embed)
				? { index: shared, degraded: combined }
				: { degraded: combined };
		}
	})();
	void indexReadyP.catch(() => undefined);

	// 4. Build the bounded Architectural Dossier on the host (sections 1–5 run in parallel with indexReadyP).
	const dossier = await buildArchitecturalDossier({
		prepared: p,
		pr,
		...(graphDiff ? { graphDiff } : {}),
		...(headGraph ? { headGraph } : {}),
		...(baseGraph ? { baseGraph } : {}),
		renames,
		loadIndex: () => indexReadyP,
		decisions,
		signal: runtime.signal,
	});

	// 5. Run ONE holistic architect session over the whole PR.
	const [persona, principles] = await Promise.all([
		fs.readFile(join(DIR, "persona.md"), "utf8"),
		fs.readFile(join(DIR, "principles.md"), "utf8"),
	]);
	const instructions = `${persona}\n\n## Principles\n${principles}`;
	const input = [
		`Review mode: ${effectiveTier}${effectiveTier === "light" ? " (focus on Reuse and Boundaries)" : " (holistic macro + meso review)"}.`,
		triageOverrideNote,
		dossier.text,
		"Read the highest-leverage files, mutual module pairs, and reuse targets in the worktree with scoped `read_file` calls, then submit your structured JSON output (0–5 grounded moves).",
	]
		.filter(Boolean)
		.join("\n\n");

	const resolvedHarness = s.harnesses.resolve("design");
	const timeoutMs = Math.max(MIN_ARCHITECT_TIMEOUT_MS, resolvedHarness.timeoutMin * 60_000);
	const keyHash = createHash("sha256")
		.update(`design-v${DESIGN_VERSION}\0`)
		.update(instructions)
		.update("\0")
		.update(input)
		.update("\0")
		.update(dossier.blobDigest)
		.digest("hex")
		.slice(0, 16);

	progressPlan(1, "holistic architect");

	const invoke = (attempt: number) =>
		s.harnesses.run(
			runtime,
			{
				key: `design-v${DESIGN_VERSION}-${keyHash}${attempt > 0 ? `-r${attempt}` : ""}`,
				role: "design",
				instructions,
				input,
				worktree: p.worktree,
				schema: RawDesignOutputSchema,
				maxTurns: 25,
				timeoutMs,
				found: (d) => d.moves.length,
			},
			context,
		);

	let res = await invoke(0);
	if (res.status !== "done") {
		res = await invoke(1);
	}

	if (res.status !== "done") {
		if (dossier.fallbackMarkdown) {
			return {
				version: DESIGN_VERSION,
				status: "degraded",
				markdown: dossier.fallbackMarkdown,
				detail: `architect session failed (${res.detail.slice(0, 160)}); showing unreviewed structural facts`,
				findings: [],
				tokens: 0,
			};
		}
		return {
			version: DESIGN_VERSION,
			status: "failed",
			detail: res.detail.slice(0, 400),
			findings: [],
			tokens: 0,
		};
	}

	// 6. Strict Host Grounding Verification (`AND` gate: changed `at` quote AND >=1 distinct `neighbor` quote).
	const eligiblePaths = new Set([...eligibleProd, ...eligibleConfig]);
	const allReads = [...res.reads, ...dossier.hostExcerpts];
	const { verified, dropped } = await verifyMoves({
		raw: res.data,
		worktree: p.worktree,
		reads: allReads,
		tracksReads: res.tracksReads,
		eligiblePaths,
		facts: dossier.facts,
	});

	const degradedNotes = [dossier.degraded].filter(Boolean) as string[];
	if (dropped > 0 && verified.length === 0) {
		degradedNotes.push(`${dropped} ungrounded design move(s) dropped by host quote verification`);
	}
	const combinedDegraded = degradedNotes.length > 0 ? degradedNotes.join("; ") : undefined;

	const rendered = renderDesignReport({
		moves: verified,
		...(res.data.summary ? { summary: res.data.summary } : {}),
		...(res.data.good ? { good: res.data.good } : {}),
		...(combinedDegraded ? { degraded: combinedDegraded } : {}),
	});

	// Design findings remain strictly summary-only (`severity: "low"`, never passed into `consolidateStage`).
	const findings: Finding[] = rendered.kept.map((m) => ({
		origin: { kind: "design" as const },
		rule: `design.${m.lens}`,
		path: m.at.path,
		startLine: m.at.startLine,
		endLine: Math.max(m.at.startLine, m.at.endLine),
		severity: "low" as const,
		category: "design",
		title: m.title,
		body: `${m.consequence} → ${m.move} (${m.principle} / ${m.refactoring}, ${m.cost})`,
		blocking: false,
		meta: {},
	}));

	return {
		version: DESIGN_VERSION,
		status: combinedDegraded ? "degraded" : "done",
		markdown: rendered.markdown,
		...(combinedDegraded ? { detail: combinedDegraded } : {}),
		findings,
		tokens: res.tokens,
		...(res.data.hypotheses.length > 0 ? { hypotheses: res.data.hypotheses.slice(0, 20) } : {}),
	};
}

/**
 * Strictly verify every model-submitted move against actual `read_file` spans (+ exact host dossier excerpts):
 *   - `at.path` must be a changed eligible file AND its quote must verify via `checkQuotes`.
 *   - At least one `neighbor` must verify via `checkQuotes` AND point to a distinct location.
 *   - `factIds` are filtered to valid host-computed dossier IDs (never bypassing quote verification).
 */
async function verifyMoves(o: {
	readonly raw: RawDesignOutput;
	readonly worktree: string;
	readonly reads: readonly { path: string; start: number; end: number }[];
	readonly tracksReads: boolean;
	readonly eligiblePaths: ReadonlySet<string>;
	readonly facts: Readonly<Record<string, string>>;
}): Promise<{ verified: DesignMove[]; dropped: number }> {
	const verified: DesignMove[] = [];
	let dropped = 0;

	for (const m of o.raw.moves) {
		const atPath = cleanPath(m.at.path);
		if (!o.eligiblePaths.has(atPath)) {
			dropped++;
			continue;
		}
		const atEv: Evidence = {
			path: atPath,
			startLine: Math.max(1, Math.floor(m.at.startLine)),
			endLine: Math.max(1, Math.floor(Math.max(m.at.startLine, m.at.endLine))),
			quote: m.at.quote,
		};
		const neighborEvs: Evidence[] = m.neighbors.map((n) => ({
			path: cleanPath(n.path),
			startLine: Math.max(1, Math.floor(n.startLine)),
			endLine: Math.max(1, Math.floor(Math.max(n.startLine, n.endLine))),
			quote: n.quote,
		}));

		let validAt: Evidence | undefined;
		let validNeighbors: Evidence[] = [];

		if (o.tracksReads) {
			const atCheck = await checkQuotes(o.worktree, o.reads, [atEv]);
			validAt = atCheck.valid[0];
			const nCheck = await checkQuotes(o.worktree, o.reads, neighborEvs);
			validNeighbors = nCheck.valid.filter((n) => isDistinctNeighbor(atEv, n));
		} else {
			validAt = atEv.quote.trim().length >= 6 ? atEv : undefined;
			validNeighbors = neighborEvs.filter((n) => n.quote.trim().length >= 6 && isDistinctNeighbor(atEv, n));
		}

		// Strict AND gate: both anchor and >=1 distinct neighbor must verify. Never bypass via factIds!
		if (!validAt || validNeighbors.length === 0) {
			dropped++;
			continue;
		}

		const validFactIds = [...new Set(m.factIds.map((id) => id.trim()).filter((id) => Object.hasOwn(o.facts, id)))];
		const sketch = trimSketch(m.sketch);
		verified.push({
			lens: normalizeLens(m.lens),
			title: m.title.trim(),
			at: validAt,
			neighbors: validNeighbors.slice(0, 4),
			factIds: validFactIds,
			consequence: m.consequence.trim(),
			move: m.move.trim(),
			...(sketch ? { sketch } : {}),
			principle: m.principle.trim() || "Architectural boundaries",
			refactoring: m.refactoring.trim() || "Move Function",
			cost: m.cost,
		});
	}

	return { verified, dropped };
}
