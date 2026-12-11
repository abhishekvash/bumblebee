/**
 * Host-computed Architectural Dossier for v2 Holistic Design Review (<= 70k chars).
 *
 * Computes all deterministic architectural signals on the host once per PR (whole-PR scope `mergeBase..headSha`):
 *   1. PR Intent (author title, body, commits wrapped in `untrusted()`).
 *   2. Repo Charter read strictly from `defaultSha` (never PR head).
 *   3. Repo directory topology + changed production & config/wiring file inventory (fan-in/fan-out deltas, tests excluded).
 *   4. Import graph delta (`CYC*` file-level value cycles, `M*` directory/module mutual pairs, `E*` new cross-module edges,
 *      hub/service-locator property accesses).
 *   5. Public contract delta (base→head exports, class public methods, barrel re-exports, filtered on exact +/- lines).
 *   6. Bounded host reuse sweep (`C*` star-clustered Channel-A overlay vector neighbors + parallel Gemini Decisions screening,
 *      revision-verified against `headSha`, plus `L*` cross-file literal hits).
 *   7. Inline diff when small (<= 24k chars), else Ranked Hotspot Reading Queue with exact changed line ranges.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import { untrusted } from "../../agents/prompts.ts";
import type { ReadSpan } from "../../agents/tools.ts";
import { pool } from "../../core/async.ts";
import { errorMessage } from "../../core/errors.ts";
import { readContainedFile } from "../../core/files.ts";
import { commitMessages, git, showFile } from "../../git/workspace.ts";
import { listBlobs } from "../../index/blobs.ts";
import { type Chunk, type SearchIndex, searchOverlayNeighbors } from "../../index/embed.ts";
import { type GraphDiff, type ImportGraph, isTestPath, moduleOf } from "../../index/imports.ts";
import { asTool, toolEnv } from "../../tooluser.ts";
import { sections } from "../diff-budget.ts";
import type { Prepared } from "../pipeline.ts";
import { isSource } from "../plan.ts";
import type { GeminiDecisions, ScreenedHit } from "./decisions.ts";
import { changedLineRanges, diffPublicSurface, overlapsAny, symbolsOf } from "./extract.ts";

const run = promisify(execFile);

export const MAX_DOSSIER_CHARS = 70_000;
const INLINE_DIFF_MAX = 24_000;
const CHARTER_FILES = ["CLAUDE.md", "AGENTS.md", ".bumblebee/REVIEW.md"] as const;
const CONFIG_WIRING_RE =
	/(^|\/)(Dockerfile(\.[^/]+)?|Makefile|package\.json|tsconfig(\.[^/]+)?\.json|pyproject\.toml|go\.mod|Cargo\.toml|[^/]+\.ya?ml|[^/]+\.toml)$/;
const IGNORED_CONFIG_RE = /(^|\/)(pnpm-lock\.yaml|yarn\.lock|\.github\/|node_modules\/)/;
const TYPE_DECL_START_RE = /^(?:export\s+)?(?:default\s+)?(?:type|interface|enum)\b/;
const BOILER_LINE_RE =
	/^\s*(?:import\s|from\s+\S+\s+import|export\s*\{|export\s*\*|\}\s*from\s|package\s|#!|\/\/|#\s|\/\*|\*|"""|''')/;

export const isConfigWiring = (path: string): boolean => CONFIG_WIRING_RE.test(path) && !IGNORED_CONFIG_RE.test(path);

export type ReuseCluster = {
	readonly id: string;
	readonly target: { readonly file: string; readonly start: number; readonly end: number; readonly inPr: boolean };
	readonly tier: "strong" | "review";
	readonly kind?: "knowledge" | "logic";
	readonly bestScore: number;
	readonly sources: {
		readonly file: string;
		readonly start: number;
		readonly end: number;
		readonly composite?: number;
		readonly sim?: number;
	}[];
	readonly targetSnippet: string;
};

export type DossierFactMap = Readonly<Record<string, string>>;

export type ArchitecturalDossier = {
	readonly text: string;
	readonly blobDigest: string;
	readonly facts: DossierFactMap;
	readonly hostExcerpts: ReadSpan[];
	readonly fallbackMarkdown: string;
	readonly degraded?: string;
	readonly reuseClusters: ReuseCluster[];
	readonly changedProdPaths: string[];
	readonly changedConfigPaths: string[];
};

const sliceLines = (lines: readonly string[], start: number, end: number, maxChars = 1500): string =>
	lines
		.slice(Math.max(0, start - 1), Math.min(lines.length, end))
		.join("\n")
		.slice(0, maxChars);

/** Count non-boilerplate lines in a code slice (used to skip trivial wrappers while keeping 6-line helpers like `contain`). */
function countNonBoilerLines(
	lines: readonly string[],
	start: number,
	end: number,
): { total: number; code: number; firstNonBlank: string } {
	const slice = lines.slice(Math.max(0, start - 1), Math.min(lines.length, end));
	let firstNonBlank = "";
	let code = 0;
	for (const raw of slice) {
		const t = raw.trim();
		if (!t) continue;
		if (!firstNonBlank) firstNonBlank = t;
		if (BOILER_LINE_RE.test(t) || t === "{" || t === "}" || t === "};" || t === ");" || t === "});" || t === "]") {
			continue;
		}
		code++;
	}
	return { total: slice.length, code, firstNonBlank };
}

const CALLABLE_HEAD_RE =
	/^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|def|func)\b|^(?:export\s+)?(?:const|let)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>|^(?:export\s+)?(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?function\*?\b|^(?:pub\s+)?(?:async\s+)?(?:fn|impl)\b/;

/** Whether a changed index chunk represents substantive callable/class implementation code worth screening for reuse. */
function isImplementationChunk(lines: readonly string[], chunk: Omit<Chunk, "text">): boolean {
	const { total, code, firstNonBlank } = countNonBoilerLines(lines, chunk.start, chunk.end);
	if (!firstNonBlank || TYPE_DECL_START_RE.test(firstNonBlank)) return false;
	const headText = lines
		.slice(Math.max(0, chunk.start - 1), Math.min(lines.length, chunk.start + 3))
		.join(" ")
		.trim();
	const isCallableOrBody =
		CALLABLE_HEAD_RE.test(headText) ||
		(chunk.start > 1 && !/^(?:export\s+)?(?:type|interface|enum|const|let)\b/.test(firstNonBlank));
	if (!isCallableOrBody) return false;
	return code >= 5 || (total >= 6 && code >= 4);
}

/** Collect whole-PR `newPath -> oldPath` renames from git. */
export async function wholePrRenames(
	mirror: string,
	mergeBase: string,
	headSha: string,
): Promise<Record<string, string>> {
	const out = await git(mirror, [
		"diff",
		"--no-ext-diff",
		"-z",
		"--name-status",
		"-M",
		`${mergeBase}..${headSha}`,
	]).catch(() => "");
	const parts = out.split("\0");
	const renames: Record<string, string> = {};
	for (let i = 0; i < parts.length - 1;) {
		const status = parts[i++];
		if (!status) continue;
		if (status.startsWith("R") || status.startsWith("C")) {
			const oldPath = parts[i++];
			const newPath = parts[i++];
			if (status.startsWith("R") && oldPath && newPath) renames[newPath] = oldPath;
		} else {
			i++;
		}
	}
	return renames;
}

/** Hash git blob OIDs for all reviewed head files so body-only edits always invalidate cached design sessions. */
async function computeBlobDigest(mirror: string, headSha: string, paths: readonly string[]): Promise<string> {
	if (paths.length === 0) return "empty";
	const out = await git(mirror, ["ls-tree", headSha, "--", ...paths]).catch(() => "");
	return createHash("sha256")
		.update(out || `${headSha}:${paths.join(",")}`)
		.digest("hex")
		.slice(0, 16);
}

/** Inspect how changed files use high-fan-in hubs (imported names + `hubFn().prop` service-locator accesses). */
function summarizeHubUsage(
	hubs: readonly { path: string; module: string; fanInHead: number; fanInBase: number }[],
	headGraph: ImportGraph | undefined,
	changedTexts: ReadonlyMap<string, string>,
): string[] {
	if (!headGraph || hubs.length === 0) return [];
	const lines: string[] = [];
	for (const hub of hubs.slice(0, 6)) {
		const importers = [...changedTexts.keys()].filter((f) => (headGraph.imports[f] ?? []).includes(hub.path));
		if (importers.length === 0) continue;
		const importedNames = new Set<string>();
		const memberProps = new Set<string>();
		const stem = (hub.path.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
		const importLineRe = new RegExp(
			`\\bimport\\s+(?:type\\s+)?\\{([^}]{1,300})\\}\\s+from\\s+['"][^'"]*${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.[a-z]+)?['"]`,
			"g",
		);
		for (const imp of importers) {
			const text = changedTexts.get(imp) ?? "";
			for (const m of text.matchAll(importLineRe)) {
				for (const rawSpec of (m[1] ?? "").split(",")) {
					const clean = rawSpec
						.replace(/^type\s+/, "")
						.trim()
						.split(/\s+as\s+/)[0]
						?.trim();
					if (clean) importedNames.add(clean);
				}
			}
		}
		// Check service-locator / namespace property access for imported value callables (e.g. `services().config`)
		for (const name of importedNames) {
			if (name.length < 3) continue;
			const callPropRe = new RegExp(
				`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(\\)\\.([A-Za-z_$][\\w$]*)`,
				"g",
			);
			for (const imp of importers) {
				const text = changedTexts.get(imp) ?? "";
				for (const m of text.matchAll(callPropRe)) {
					if (m[1]) memberProps.add(`${name}().${m[1]}`);
				}
			}
		}
		const namesStr = [...importedNames].sort().slice(0, 8).join(", ");
		const propsStr = [...memberProps].sort().slice(0, 8).join(", ");
		lines.push(
			`- \`${hub.path}\` (fanIn ${hub.fanInBase}→${hub.fanInHead}, used by ${importers.length} changed file(s))` +
				`${namesStr ? ` · imports: ${namesStr}` : ""}` +
				`${propsStr ? ` · accesses: ${propsStr}` : ""}`,
		);
	}
	return lines;
}

/** Build the deterministic fallback markdown shown if the architect LLM session fails. */
function buildFallbackMarkdown(graphDiff: GraphDiff | undefined, clusters: readonly ReuseCluster[]): string {
	const sectionsOut: string[] = [];
	if (graphDiff) {
		if (graphDiff.fileValueCycles.length > 0) {
			const rows = graphDiff.fileValueCycles.map(
				(c) => `- **${c.id}** (${c.kind} file value cycle): ${c.files.map((f) => `\`${f}\``).join(" ↔ ")}`,
			);
			sectionsOut.push(`**New/grown file-level value cycles**\n${rows.join("\n")}`);
		}
		const newPairs = graphDiff.mutualModulePairs.filter((p) => p.isNewPair);
		if (newPairs.length > 0) {
			const rows = newPairs
				.slice(0, 8)
				.map(
					(p) =>
						`- **${p.id}** (\`${p.a}\` ↔ \`${p.b}\`, ${p.valueBothWays ? "value ↔ value" : "type-only one-way"}): ` +
						`${p.aToBSamples[0] ? `\`${p.aToBSamples[0].from}\` → \`${p.aToBSamples[0].to}\`` : ""}` +
						`${p.bToASamples[0] ? ` & \`${p.bToASamples[0].from}\` → \`${p.bToASamples[0].to}\`` : ""}`,
				);
			sectionsOut.push(`**New bidirectional module pairs (directory-level)**\n${rows.join("\n")}`);
		}
	}
	const strong = clusters.filter((c) => c.tier === "strong");
	if (strong.length > 0) {
		const rows = strong
			.slice(0, 8)
			.map(
				(c) =>
					`- **${c.id}** target \`${c.target.file}:${c.target.start}-${c.target.end}\` ← ` +
					c.sources.map((s) => `\`${s.file}:${s.start}-${s.end}\``).join(", "),
			);
		sectionsOut.push(`**Strong reuse candidates (unreviewed)**\n${rows.join("\n")}`);
	}
	if (sectionsOut.length === 0) return "";
	return `_Unreviewed structural facts (architect session unavailable):_\n\n${sectionsOut.join("\n\n")}`;
}

export async function buildArchitecturalDossier(o: {
	readonly prepared: Prepared;
	readonly pr: { readonly title: string; readonly body: string };
	readonly graphDiff?: GraphDiff;
	readonly headGraph?: ImportGraph;
	readonly baseGraph?: ImportGraph;
	readonly renames?: Readonly<Record<string, string>>;
	readonly loadIndex: () => Promise<{ index?: SearchIndex; degraded?: string }>;
	readonly decisions: GeminiDecisions;
	readonly degraded?: string | null;
	readonly signal?: AbortSignal;
}): Promise<ArchitecturalDossier> {
	const p = o.prepared;
	const skippedSet = new Set(p.plan.skipped);
	const excludedSet = new Set(p.plan.excluded);
	const realWorktree = await fs.realpath(p.worktree);
	const renames = o.renames ?? (await wholePrRenames(p.mirror, p.mergeBase, p.headSha));

	const changedProdPaths = p.changedPaths.filter(
		(f) => isSource(f) && !isTestPath(f) && !skippedSet.has(f) && !excludedSet.has(f),
	);
	const changedConfigPaths = p.changedPaths.filter(
		(f) => isConfigWiring(f) && !isSource(f) && !skippedSet.has(f) && !excludedSet.has(f),
	);
	const changedTestCount = p.changedPaths.filter(isTestPath).length;
	const lineRanges = changedLineRanges(p.diff);

	// Cache worktree head file reads (symlink-safe + size-capped at 500 KB)
	const headFileCache = new Map<string, string | null>();
	const readHeadFile = async (relPath: string): Promise<string | null> => {
		const cached = headFileCache.get(relPath);
		if (cached !== undefined) return cached;
		const text = (await readContainedFile(realWorktree, relPath, 500_000)) ?? null;
		headFileCache.set(relPath, text);
		return text;
	};

	const changedTexts = new Map<string, string>();
	const changedLinesMap = new Map<string, string[]>();
	await Promise.all(
		[...changedProdPaths, ...changedConfigPaths].map(async (f) => {
			const text = await readHeadFile(f);
			if (text !== null) {
				changedTexts.set(f, text);
				changedLinesMap.set(f, text.split("\n"));
			}
		}),
	);

	const [commits, blobDigest, treeBlobs, charterTexts] = await Promise.all([
		commitMessages(p.mirror, p.mergeBase, p.headSha).catch(() => ""),
		computeBlobDigest(p.mirror, p.headSha, [...changedProdPaths, ...changedConfigPaths]),
		listBlobs(p.mirror, p.headSha).catch(() => []),
		Promise.all(
			CHARTER_FILES.map(async (f) => ({
				path: f,
				text: p.defaultSha ? await showFile(p.mirror, p.defaultSha, f).catch(() => undefined) : undefined,
			})),
		),
	]);

	const facts: Record<string, string> = {};
	const hostExcerpts: ReadSpan[] = [];
	const notes: string[] = [];
	if (o.degraded) notes.push(o.degraded);

	// --- Section 1: PR Intent & Scope ---
	const intentLines = [
		"## 1. PR Intent & Scope",
		`Scope: whole PR (\`${p.mergeBase.slice(0, 8)}..${p.headSha.slice(0, 8)}\`) · ` +
			`${changedProdPaths.length} production source file(s), ${changedConfigPaths.length} config/wiring file(s), ` +
			`${changedTestCount} test file(s), ${p.plan.skipped.length} skipped, ${p.plan.excluded.length} excluded.`,
		o.pr.title ? untrusted("pr.title", o.pr.title.slice(0, 300)) : "",
		o.pr.body.trim() ? untrusted("pr.body", o.pr.body.trim().slice(0, 2000)) : "",
		commits.trim() ? untrusted("commits", commits.trim().slice(0, 1500)) : "",
	].filter(Boolean);
	const secIntent = intentLines.join("\n\n");

	// --- Section 2: Repo Charter (STRICTLY from base/defaultSha) ---
	const charterParts: string[] = [];
	let charterBudget = 3500;
	for (const c of charterTexts) {
		if (!c.text?.trim() || charterBudget <= 200) continue;
		const snippet = c.text.trim().slice(0, charterBudget);
		charterParts.push(`### ${c.path} (from base ${p.defaultSha.slice(0, 8)})\n${snippet}`);
		charterBudget -= snippet.length;
	}
	const secCharter =
		charterParts.length > 0
			? `## 2. Repo Charter (base branch conventions)\n${charterParts.join("\n\n")}`
			: "## 2. Repo Charter\nNo CLAUDE.md / AGENTS.md / .bumblebee/REVIEW.md found on base branch.";

	// --- Section 3: Repo Topology & Changed Inventory ---
	const roots = o.headGraph?.packageRoots ?? [];
	const modTotal = new Map<string, number>();
	for (const b of treeBlobs) {
		if (!isSource(b.path) || isTestPath(b.path) || /(^|\/)(node_modules|dist|build|vendor)\//.test(b.path)) continue;
		const m = moduleOf(b.path, roots);
		modTotal.set(m, (modTotal.get(m) ?? 0) + 1);
	}
	const modChanged = new Map<string, number>();
	for (const f of [...changedProdPaths, ...changedConfigPaths]) {
		const m = moduleOf(f, roots);
		modChanged.set(m, (modChanged.get(m) ?? 0) + 1);
	}
	const topoRows = [...new Set([...modTotal.keys(), ...modChanged.keys()])]
		.sort()
		.slice(0, 50)
		.map((m) => {
			const tot = modTotal.get(m) ?? 0;
			const chg = modChanged.get(m) ?? 0;
			return `- \`${m}\`: ${tot} prod file(s)${chg > 0 ? ` **[${chg} changed in PR]**` : ""}`;
		});

	const degByPath = new Map((o.graphDiff?.degrees ?? []).map((d) => [d.path, d]));
	const lineCountOf = (ranges: readonly [number, number][]) => ranges.reduce((s, [a, b]) => s + (b - a + 1), 0);
	const invRows = [...changedProdPaths, ...changedConfigPaths].slice(0, 70).map((f) => {
		const r = lineRanges.get(f);
		const addN = r ? lineCountOf(r.added) : 0;
		const delN = r ? lineCountOf(r.deleted) : 0;
		const d = degByPath.get(f);
		const mod = d?.module ?? moduleOf(f, roots);
		const renamed = renames[f] ? ` (renamed from \`${renames[f]}\`)` : "";
		const kindTag = isConfigWiring(f) && !isSource(f) ? " [config/wiring]" : "";
		const degStr = d ? ` · fanIn ${d.fanInBase}→${d.fanInHead}, fanOut ${d.fanOutBase}→${d.fanOutHead}` : "";
		return `- \`${f}\`${kindTag}${renamed} [${mod}] +${addN}/-${delN}${degStr}`;
	});
	const secTopology = [
		"## 3. Repository Module Topology & Changed Inventory",
		topoRows.join("\n"),
		"",
		"### Changed Production & Config/Wiring Files (test fan-in excluded)",
		invRows.join("\n") || "_none_",
		changedProdPaths.length + changedConfigPaths.length > 70
			? `_(${changedProdPaths.length + changedConfigPaths.length - 70} more changed files omitted from inventory)_`
			: "",
	]
		.filter(Boolean)
		.join("\n");

	// --- Section 4: Import Graph Delta ---
	const graphLines: string[] = ["## 4. Import Graph Delta (base → head, production files only)"];
	if (!o.graphDiff) {
		graphLines.push("_Import graph unavailable for this repository._");
	} else {
		const gd = o.graphDiff;
		if (gd.hasGoFiles) {
			graphLines.push(
				"_Note: Go files are grouped at package/directory level; file-level cycle checks are skipped for Go._",
			);
		}
		if (gd.hasLowConfidencePython) {
			graphLines.push(
				"_Note: Some Python edges were suffix-resolved (marked low-confidence); verify imports with `read_file`._",
			);
		}
		// 4a. File-level value cycles
		graphLines.push("### File-level value cycles (Tarjan SCC on non-Go runtime edges only)");
		if (gd.fileValueCycles.length === 0) {
			graphLines.push("None (0 new or grown file-level value cycles).");
		} else {
			for (const c of gd.fileValueCycles.slice(0, 10)) {
				const desc = `${c.kind} file value cycle: ${c.files.join(" ↔ ")}`;
				facts[c.id] = desc;
				graphLines.push(`- **${c.id}** (${c.kind}): ${c.files.map((f) => `\`${f}\``).join(" ↔ ")}`);
			}
		}
		// 4b. Module-level bidirectional pairs (show all NEW pairs, plus up to 3 pre-existing touched pairs)
		graphLines.push("");
		graphLines.push(
			"### Module-level bidirectional pairs touched by PR (directory-level ownership overlap, NOT file cycles)",
		);
		const newPairs = gd.mutualModulePairs.filter((mp) => mp.isNewPair);
		const prePairs = gd.mutualModulePairs.filter((mp) => !mp.isNewPair);
		const shownPairs = [...newPairs.slice(0, 12), ...prePairs.slice(0, 3)];
		if (shownPairs.length === 0) {
			graphLines.push("None.");
		} else {
			for (const mp of shownPairs) {
				const kind = mp.valueBothWays
					? "value ↔ value"
					: mp.aToBTypeOnly && mp.bToATypeOnly
						? "type-only ↔ type-only"
						: "value + type-only";
				const a2b = mp.aToBSamples
					.slice(0, 2)
					.map((e) => `\`${e.from}\`→\`${e.to}\`${e.typeOnly ? "(type)" : ""}`)
					.join(", ");
				const b2a = mp.bToASamples
					.slice(0, 2)
					.map((e) => `\`${e.from}\`→\`${e.to}\`${e.typeOnly ? "(type)" : ""}`)
					.join(", ");
				facts[mp.id] = `${mp.isNewPair ? "new" : "existing"} mutual module pair ${mp.a} <-> ${mp.b} (${kind})`;
				graphLines.push(
					`- **${mp.id}** \`${mp.a}\` ↔ \`${mp.b}\` [${mp.isNewPair ? "NEW in PR" : "pre-existing"}, ${kind}]`,
				);
				if (a2b) graphLines.push(`  - ${mp.a} → ${mp.b}: ${a2b}`);
				if (b2a) graphLines.push(`  - ${mp.b} → ${mp.a}: ${b2a}`);
			}
		}
		// 4c. New cross-module edges table
		graphLines.push("");
		graphLines.push("### New / augmented cross-module edges (factual table)");
		if (gd.newModuleEdges.length === 0) {
			graphLines.push("None.");
		} else {
			graphLines.push(
				"| ID | Edge | NewModEdge | TypeOnly | MutualAtHead | ReverseAtBase | SrcOutAtBase | Sample file edges |",
			);
			graphLines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
			for (const e of gd.newModuleEdges.slice(0, 30)) {
				const samples = e.fileEdges
					.slice(0, 2)
					.map((s) => `\`${s.from}\`→\`${s.to}\`${s.typeOnly ? "(type)" : ""}${s.lowConfidence ? "(low-conf)" : ""}`)
					.join("; ");
				facts[e.id] = `${e.from} -> ${e.to} (typeOnly=${e.typeOnly}, mutualAtHead=${e.mutualAtHead})`;
				graphLines.push(
					`| ${e.id} | \`${e.from}\` → \`${e.to}\` | ${e.isNewModuleEdge ? "yes" : "no"} | ${e.typeOnly ? "yes" : "no"} | ${e.mutualAtHead ? (e.mutualValueAtHead ? "yes (val)" : "yes (type)") : "no"} | ${e.reverseAtBase ? "yes" : "no"} | ${e.sourceOutDegreeAtBase} | ${samples} |`,
				);
			}
		}
		// 4d. High-fan-in hub usage
		const hubLines = summarizeHubUsage(gd.highFanInHubs, o.headGraph, changedTexts);
		if (hubLines.length > 0) {
			graphLines.push("", "### High-fan-in hubs used by changed files", ...hubLines);
		}
	}
	const secGraph = graphLines.join("\n");

	// --- Section 5: Public Contract Delta ---
	const surfaceLines: string[] = ["## 5. Public Contract Delta (base → head, exact changed lines)"];
	const allLiterals = new Map<string, string>();
	const pubDeltaFiles = new Set<string>();
	await Promise.all(
		changedProdPaths.map(async (f) => {
			const headText = changedTexts.get(f);
			const oldPath = renames[f] ?? f;
			const baseText = await showFile(p.mirror, p.mergeBase, oldPath).catch(() => undefined);
			const headSym = headText ? symbolsOf(f, headText) : undefined;
			const baseSym = baseText ? symbolsOf(f, baseText) : undefined;
			for (const lit of headSym?.literals ?? []) {
				if (!allLiterals.has(lit.literal)) allLiterals.set(lit.literal, lit.from);
			}
			const delta = diffPublicSurface(f, baseSym, headSym, lineRanges.get(f));
			const hasDelta =
				delta.added.length > 0 ||
				delta.removed.length > 0 ||
				delta.changed.length > 0 ||
				delta.reexportsAdded.length > 0 ||
				delta.reexportsRemoved.length > 0;
			if (!hasDelta) return;
			pubDeltaFiles.add(f);
			const parts: string[] = [`- \`${f}\`:`];
			for (const s of delta.added.slice(0, 12)) parts.push(`  - + \`${s.signature}\` (L${s.start}-${s.end})`);
			for (const s of delta.removed.slice(0, 12)) parts.push(`  - - \`${s.signature}\` (was L${s.start}-${s.end})`);
			for (const c of delta.changed.slice(0, 8))
				parts.push(`  - ~ \`${c.base.signature}\` → \`${c.head.signature}\` (L${c.head.start}-${c.head.end})`);
			for (const r of delta.reexportsAdded.slice(0, 6)) parts.push(`  - + re-export: \`${r}\``);
			for (const r of delta.reexportsRemoved.slice(0, 6)) parts.push(`  - - re-export: \`${r}\``);
			surfaceLines.push(parts.join("\n"));
		}),
	);
	if (pubDeltaFiles.size === 0) surfaceLines.push("No public export or barrel changes detected.");
	const secSurface = surfaceLines.join("\n").slice(0, 12_000);

	// --- Section 6: Bounded Host Reuse Sweep (Channel A Overlay Vectors + Decisions + rg Literals) ---
	const reuseClusters: ReuseCluster[] = [];
	const reuseLines: string[] = ["## 6. Host Reuse Sweep (revision-verified against PR head)"];
	const gotIndex = await o.loadIndex();
	if (gotIndex.degraded) notes.push(gotIndex.degraded);

	const prPathSet = new Set(p.changedPaths);
	const changedProdSet = new Set(changedProdPaths);

	if (gotIndex.index && changedProdPaths.length > 0) {
		try {
			const groups = await searchOverlayNeighbors(gotIndex.index, {
				changedPaths: changedProdSet,
				topk: 8,
				minSim: 0.72,
				maxQueries: 40,
				maxPerDir: 6,
				filterQuery: (chunk) => {
					const lines = changedLinesMap.get(chunk.path);
					if (!lines) return false;
					const ranges = lineRanges.get(chunk.path);
					if (ranges && ranges.added.length > 0 && !overlapsAny(chunk.start, chunk.end, ranges.added)) {
						return false;
					}
					return isImplementationChunk(lines, chunk);
				},
			});

			// Hydrate & screen in parallel (bounded concurrency)
			type ScreenedEntry = {
				source: { file: string; start: number; end: number };
				hit: ScreenedHit;
				targetText: string;
			};
			const screenedEntries: ScreenedEntry[] = [];
			const seenDecisionNote = new Set<string>();

			await pool(groups, 10, async (g) => {
				o.signal?.throwIfAborted();
				const srcLines = changedLinesMap.get(g.source.file);
				if (!srcLines) return;
				const srcText = sliceLines(srcLines, g.source.start, g.source.end, 1500);
				if (!srcText.trim()) return;

				// Revision-verify EVERY candidate neighbor against PR headSha (worktree) before screening
				const hydrated: { file: string; start: number; end: number; text: string; p: number; inPr?: boolean }[] = [];
				for (const h of g.hits) {
					if (isTestPath(h.file) || skippedSet.has(h.file) || excludedSet.has(h.file)) continue;
					const targetHead = await readHeadFile(h.file);
					if (!targetHead) continue;
					const tLines = targetHead.split("\n");
					if (h.start > tLines.length) continue;
					const text = sliceLines(tLines, h.start, h.end, 1500);
					if (!text.trim()) continue;
					// Skip pure type-only target chunks
					const first = text
						.split("\n")
						.map((l) => l.trim())
						.find(Boolean);
					if (first && TYPE_DECL_START_RE.test(first)) continue;
					hydrated.push({
						file: h.file,
						start: h.start,
						end: Math.min(h.end, tLines.length),
						text,
						p: h.p,
						...(prPathSet.has(h.file) ? { inPr: true } : {}),
					});
				}
				if (hydrated.length === 0) return;

				const screenRes = await o.decisions.screen(srcText, hydrated);
				if (!screenRes.screened && screenRes.reason && !seenDecisionNote.has(screenRes.reason)) {
					seenDecisionNote.add(screenRes.reason);
					notes.push(screenRes.reason);
				}
				const textByKey = new Map(hydrated.map((h) => [`${h.file}:${h.start}-${h.end}`, h.text]));
				for (const r of screenRes.ranked) {
					if (r.tier === "drop") continue;
					const targetText = textByKey.get(`${r.file}:${r.start}-${r.end}`) ?? "";
					screenedEntries.push({
						source: { file: g.source.file, start: g.source.start, end: g.source.end },
						hit: r,
						targetText,
					});
				}
			});

			// Star-cluster around existing target (not connected components)
			type StarBucket = {
				target: { file: string; start: number; end: number; inPr: boolean };
				tier: "strong" | "review";
				kind?: "knowledge" | "logic";
				bestScore: number;
				targetSnippet: string;
				sources: Map<string, { file: string; start: number; end: number; composite?: number; sim?: number }>;
			};
			const buckets = new Map<string, StarBucket>();
			// Prefer anchoring on an existing (non-PR) file when a PR-internal pair appears in both directions
			const pairSeen = new Set<string>();
			for (const entry of screenedEntries) {
				const sKey = `${entry.source.file}:${entry.source.start}-${entry.source.end}`;
				const tKey = `${entry.hit.file}:${entry.hit.start}-${entry.hit.end}`;
				const unordered = sKey < tKey ? `${sKey}\0${tKey}` : `${tKey}\0${sKey}`;
				// Dedupe exact bidirectional A<->B duplicates when both sides are in the PR
				if (entry.hit.inPr && pairSeen.has(unordered)) continue;
				pairSeen.add(unordered);

				const bucketKey = `${entry.hit.file}:${Math.floor(entry.hit.start / 15)}`;
				const score = entry.hit.composite ?? entry.hit.p ?? 0;
				let b = buckets.get(bucketKey);
				if (!b) {
					b = {
						target: {
							file: entry.hit.file,
							start: entry.hit.start,
							end: entry.hit.end,
							inPr: !!entry.hit.inPr,
						},
						tier: entry.hit.tier === "strong" ? "strong" : "review",
						...(entry.hit.kind ? { kind: entry.hit.kind } : {}),
						bestScore: score,
						targetSnippet: entry.targetText,
						sources: new Map(),
					};
					buckets.set(bucketKey, b);
				} else {
					if (entry.hit.tier === "strong") b.tier = "strong";
					if (score > b.bestScore) {
						b.bestScore = score;
						b.target = {
							file: entry.hit.file,
							start: entry.hit.start,
							end: entry.hit.end,
							inPr: !!entry.hit.inPr,
						};
						b.targetSnippet = entry.targetText;
						if (entry.hit.kind) b.kind = entry.hit.kind;
					}
				}
				const prevSrc = b.sources.get(sKey);
				if (!prevSrc || score > (prevSrc.composite ?? prevSrc.sim ?? 0)) {
					b.sources.set(sKey, {
						file: entry.source.file,
						start: entry.source.start,
						end: entry.source.end,
						...(entry.hit.composite !== undefined ? { composite: entry.hit.composite } : {}),
						...(entry.hit.p !== undefined ? { sim: entry.hit.p } : {}),
					});
				}
			}

			const sortedBuckets = [...buckets.values()].sort(
				(a, b) =>
					Number(b.tier === "strong") - Number(a.tier === "strong") ||
					b.sources.size - a.sources.size ||
					b.bestScore - a.bestScore ||
					a.target.file.localeCompare(b.target.file),
			);

			for (const [idx, b] of sortedBuckets.slice(0, 18).entries()) {
				const id = `C${idx + 1}`;
				const sources = [...b.sources.values()];
				reuseClusters.push({
					id,
					target: b.target,
					tier: b.tier,
					...(b.kind ? { kind: b.kind } : {}),
					bestScore: b.bestScore,
					sources,
					targetSnippet: b.targetSnippet,
				});
				facts[id] =
					`reuse cluster (${b.tier}) target ${b.target.file}:${b.target.start}-${b.target.end} <- ${sources.map((s) => `${s.file}:${s.start}-${s.end}`).join(", ")}`;
			}
		} catch (e: unknown) {
			if (o.signal?.aborted) throw e;
			notes.push(`semantic reuse sweep failed: ${errorMessage(e).slice(0, 160)}`);
		}
	}

	if (reuseClusters.length === 0) {
		reuseLines.push(
			notes.length > 0
				? `_No screened reuse clusters (degraded: ${notes.join("; ")})._`
				: "No strong or review semantic reuse clusters above threshold.",
		);
	} else {
		for (const c of reuseClusters) {
			const tag = `[${c.tier}${c.kind ? `/${c.kind}` : ""}]${c.target.inPr ? " [in PR]" : " [existing]"}`;
			const srcSummary = c.sources
				.slice(0, 4)
				.map(
					(s) =>
						`\`${s.file}:${s.start}-${s.end}\` (${s.composite !== undefined ? `score=${s.composite}` : `sim=${s.sim ?? "?"}`})`,
				)
				.join(", ");
			reuseLines.push(
				`- **${c.id}** ${tag} target \`${c.target.file}:${c.target.start}-${c.target.end}\` ← ${srcSummary}`,
			);
			// Embed compact verified target excerpt (up to 8 lines) and record exact ReadSpan
			const tSnippetLines = c.targetSnippet.split("\n").slice(0, 8);
			if (tSnippetLines.length > 0) {
				const endLine = c.target.start + tSnippetLines.length - 1;
				hostExcerpts.push({ path: c.target.file, start: c.target.start, end: endLine });
				reuseLines.push(
					untrusted(`excerpt:${c.target.file}:${c.target.start}-${endLine}`, tSnippetLines.join("\n").slice(0, 500)),
				);
			}
		}
	}

	// Bounded `rg` cross-file domain literal matches
	const litHits: string[] = [];
	const litEntries = [...allLiterals.entries()].slice(0, 15);
	for (const [lit, from] of litEntries) {
		try {
			const { stdout } = await run(...asTool("rg", ["--no-config", "-n", "-F", "--max-count", "4", "-e", lit, "."]), {
				cwd: realWorktree,
				maxBuffer: 4 << 20,
				timeout: 15_000,
				env: toolEnv(),
			});
			const matches = stdout
				.split("\n")
				.filter(Boolean)
				.map((l) => l.replace(/^\.\//, ""))
				.filter((l) => {
					const path = l.split(":", 1)[0] ?? "";
					return path && path !== from && !isTestPath(path) && !skippedSet.has(path) && !excludedSet.has(path);
				})
				.slice(0, 4);
			if (matches.length > 0) {
				const id = `L${litHits.length + 1}`;
				facts[id] = `literal "${lit}" in ${from} also matched ${matches.length} other file(s)`;
				litHits.push(`- **${id}** \`"${lit.slice(0, 80)}"\` (from \`${from}\`):\n  ${matches.join("\n  ")}`);
			}
		} catch {
			/* no matches */
		}
	}
	if (litHits.length > 0) {
		reuseLines.push("", "### Cross-file domain literal matches", ...litHits.slice(0, 10));
	}
	const secReuse = reuseLines.join("\n").slice(0, 16_000);

	// --- Section 7: Inline Diff (if small) OR Ranked Hotspot Reading Queue (never `fitDiff`) ---
	const reviewedSet = new Set([...changedProdPaths, ...changedConfigPaths]);
	const reviewedDiff = sections(p.diff)
		.filter((s) => reviewedSet.has(s.path))
		.map((s) => s.text)
		.join("");

	const staticLen =
		secIntent.length + secCharter.length + secTopology.length + secGraph.length + secSurface.length + secReuse.length;
	const remainingBudget = MAX_DOSSIER_CHARS - staticLen - 600;
	let secDiffOrQueue: string;

	if (reviewedDiff.length > 0 && reviewedDiff.length <= INLINE_DIFF_MAX && reviewedDiff.length <= remainingBudget) {
		secDiffOrQueue = `## 7. Full Diff (production & config/wiring)\n${untrusted("diff", reviewedDiff)}`;
	} else {
		// Score every changed production + config/wiring file for the Hotspot Reading Queue
		const reuseHitCount = new Map<string, number>();
		for (const c of reuseClusters) {
			const w = c.tier === "strong" ? 4 : 2;
			reuseHitCount.set(c.target.file, (reuseHitCount.get(c.target.file) ?? 0) + w);
			for (const s of c.sources) reuseHitCount.set(s.file, (reuseHitCount.get(s.file) ?? 0) + w);
		}
		const edgeWeight = new Map<string, number>();
		const edgeReasons = new Map<string, Set<string>>();
		const addReason = (f: string, r: string, w: number) => {
			edgeWeight.set(f, (edgeWeight.get(f) ?? 0) + w);
			const set = edgeReasons.get(f) ?? new Set<string>();
			set.add(r);
			edgeReasons.set(f, set);
		};
		for (const c of o.graphDiff?.fileValueCycles ?? []) {
			for (const f of c.files) addReason(f, `${c.id} file value cycle`, 10);
		}
		for (const mp of o.graphDiff?.mutualModulePairs ?? []) {
			if (!mp.isNewPair) continue;
			for (const s of [...mp.aToBSamples, ...mp.bToASamples]) {
				if (reviewedSet.has(s.from)) addReason(s.from, `${mp.id} mutual pair`, 6);
				if (reviewedSet.has(s.to)) addReason(s.to, `${mp.id} mutual pair`, 4);
			}
		}
		for (const e of o.graphDiff?.newModuleEdges ?? []) {
			if (!e.isNewModuleEdge) continue;
			for (const s of e.fileEdges) {
				if (reviewedSet.has(s.from)) addReason(s.from, `${e.id} new cross-module edge`, 3);
			}
		}

		const ranked = [...reviewedSet]
			.map((f) => {
				const r = lineRanges.get(f);
				const addN = r ? lineCountOf(r.added) : 0;
				const delN = r ? lineCountOf(r.deleted) : 0;
				const d = degByPath.get(f);
				const fanDelta = d ? Math.abs(d.fanInHead - d.fanInBase) + Math.abs(d.fanOutHead - d.fanOutBase) : 0;
				const reasons = new Set<string>(edgeReasons.get(f) ?? []);
				const reuseW = reuseHitCount.get(f) ?? 0;
				if (reuseW > 0) reasons.add("reuse cluster");
				if (isConfigWiring(f) && !isSource(f)) reasons.add("config/wiring boundary");
				if (pubDeltaFiles.has(f)) reasons.add("public API delta");
				if (fanDelta >= 3) reasons.add(`fan Δ=${fanDelta}`);
				const score =
					(edgeWeight.get(f) ?? 0) +
					reuseW +
					(isConfigWiring(f) && !isSource(f) ? 6 : 0) +
					(pubDeltaFiles.has(f) ? 2 : 0) +
					Math.min(5, fanDelta) +
					Math.min(4, Math.log2(addN + delN + 1));
				return { path: f, score, reasons: [...reasons], ranges: r, addN, delN };
			})
			.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

		const fmtRanges = (rs: readonly [number, number][] | undefined) =>
			rs && rs.length > 0
				? rs
						.slice(0, 6)
						.map(([a, b]) => (a === b ? `L${a}` : `L${a}-${b}`))
						.join(", ") + (rs.length > 6 ? `, …(+${rs.length - 6})` : "")
				: "whole file";

		const queueRows = ranked
			.slice(0, 20)
			.map(
				(q, i) =>
					`${i + 1}. \`${q.path}\` (+${q.addN}/-${q.delN}) · changed lines: ${fmtRanges(q.ranges?.added)}` +
					`${q.reasons.length ? ` · why: ${q.reasons.join(", ")}` : ""}`,
			);
		secDiffOrQueue = [
			`## 7. Ranked Hotspot Reading Queue (diff is ${reviewedDiff.length} chars; inspect via \`read_file\` with scoped ranges)`,
			...queueRows,
		].join("\n");
	}

	const degraded = notes.length > 0 ? [...new Set(notes)].join("; ") : undefined;
	const header = degraded
		? `> DEGRADED DOSSIER: ${degraded}. Disclose incomplete sweep coverage and do not issue an unqualified "clean" verdict.\n\n`
		: "";
	const fullText =
		`${header}${[secIntent, secCharter, secTopology, secGraph, secSurface, secReuse, secDiffOrQueue].join("\n\n")}`.slice(
			0,
			MAX_DOSSIER_CHARS,
		);

	return {
		text: fullText,
		blobDigest,
		facts,
		hostExcerpts,
		fallbackMarkdown: buildFallbackMarkdown(o.graphDiff, reuseClusters),
		...(degraded ? { degraded } : {}),
		reuseClusters,
		changedProdPaths,
		changedConfigPaths,
	};
}
