/**
 * Shared Stage 1 unit-runner module (converged for `precision`, `hunt`, and any future Stage 1 reviewer).
 *
 * Owns:
 *   - Splitting large units into file batches (`planBatches`, `splitBatch`)
 *   - Cross-area, sibling-part, and sibling-batch prompt framing
 *   - Pooled parallel execution through `HarnessRunner.run(...)`
 *   - Retry & batch-halving rounds on typed `turn_limit` / `timeout` failures
 *   - `UnitReads` coverage accounting
 */
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { z } from "zod";
import { untrusted } from "../agents/prompts.ts";
import type { ReadSpan } from "../agents/tools.ts";
import { PIPELINE_DEFAULTS } from "../config/constants.ts";
import { pool } from "../core/async.ts";
import { BINARY_FILE } from "../core/files.ts";
import type { AnyRuntime } from "../durable/util.ts";
import type { HarnessDone, HarnessFailureKind, RoleName } from "../harnesses/types.ts";
import { services } from "../runtime.ts";
import type { UnitReads } from "./coverage.ts";
import { progressPlan } from "./progress.ts";
import { excludeHint } from "./prompts.ts";
import { preReadBatchFiles } from "./repo-context.ts";

export type Stage1Unit = {
	index: number;
	area: number;
	areaName: string;
	part: number;
	of: number;
	paths: string[];
	diff: (keep?: (path: string) => boolean) => Promise<string>;
	slice?: string;
	repoTree?: string;
	callers?: string;
};

export type Stage1Area = { name: string; paths: string[] };

export type Stage1Batch = {
	unit: Stage1Unit;
	paths: string[];
	diff: string;
	label: string;
	/** Exact worktree line spans pre-injected into the prompt so the model doesn't waste Turn 1 re-reading them. */
	hostExcerpts?: ReadSpan[];
};

export type Stage1BatchDone<T> = {
	batch: Stage1Batch;
	result: HarnessDone<T>;
};

export type Stage1RunOutcome<T> = {
	status: "done" | "partial" | "failed" | "skipped";
	detail?: string;
	completed: Stage1BatchDone<T>[];
	areas: number;
	units: number;
	unitReads: UnitReads;
	tokens: number;
	reads: number;
	model?: string;
};

const sha16 = (...xs: string[]) => {
	const h = createHash("sha256");
	for (const x of xs) h.update(x).update("\0");
	return h.digest("hex").slice(0, 16);
};

export async function runStage1Units<T>(
	runtime: AnyRuntime,
	a: {
		role: RoleName;
		keyPrefix: string;
		instructions: string;
		schema: z.ZodType<T>;
		units: readonly Stage1Unit[];
		areas: readonly Stage1Area[];
		commits?: () => Promise<string>;
		title: string;
		body: string;
		worktree: string;
		reviewMd?: string;
		background?: string;
		exclude?: readonly string[];
		parallel?: number;
		batchFiles?: number;
		maxTurns?: number;
		found?: (data: T) => number;
		/** Optional callback fired immediately as each batch succeeds (enables streaming downstream verification). */
		onBatchDone?: (done: Stage1BatchDone<T>) => void;
	},
	context: Context,
): Promise<Stage1RunOutcome<T>> {
	const unitReads: UnitReads = {};
	const units = a.units.filter((u) => u.paths.length > 0);
	if (units.length === 0) {
		return {
			status: "skipped",
			detail: "no reviewable changed files",
			completed: [],
			areas: 0,
			units: 0,
			unitReads,
			tokens: 0,
			reads: 0,
		};
	}

	const instructions = [
		a.instructions,
		a.background ? `## Repository background\n${a.background.trim()}` : "",
		a.reviewMd ? `## Repository review notes (maintained by the team)\n${a.reviewMd.trim()}` : "",
	]
		.filter(Boolean)
		.join("\n\n");

	const commits = a.commits ? await a.commits().catch(() => "") : "";
	const list = (xs: readonly { name: string; paths: string[] }[]) =>
		xs
			.map(
				(p) =>
					`- ${p.name}: ${p.paths.slice(0, 12).join(", ")}${p.paths.length > 12 ? `, … (${p.paths.length - 12} more)` : ""}`,
			)
			.join("\n");
	const parallel = a.parallel ?? services().harnesses.resolve(a.role).concurrency;
	const areaCount = new Set(units.map((u) => u.area)).size;
	const batchFiles = a.batchFiles ?? PIPELINE_DEFAULTS.huntBatchFiles;
	const partName = (x: Stage1Unit) => (x.of > 1 ? `${x.areaName} (part ${x.part + 1} of ${x.of})` : x.areaName);

	const batchOf = async (unit: Stage1Unit, paths: string[], label: string): Promise<Stage1Batch> => {
		const mine = new Set(paths);
		return { unit, paths, diff: await unit.diff((p) => mine.has(p)), label };
	};
	const batchesOf = async (unit: Stage1Unit): Promise<Stage1Batch[]> => {
		const groups = planBatches(unit.paths, batchFiles);
		if (groups.length === 1) return [{ unit, paths: unit.paths, diff: await unit.diff(), label: partName(unit) }];
		return Promise.all(
			groups.map((paths, b) => batchOf(unit, paths, `${partName(unit)}, batch ${b + 1} of ${groups.length}`)),
		);
	};
	const halves = (bt: Stage1Batch): Promise<Stage1Batch[]> =>
		Promise.all(
			splitBatch(bt.paths).map((paths, k) =>
				batchOf(bt.unit, paths, `${bt.label} (${k === 0 ? "first" : "second"} half)`),
			),
		);
	const byLabel = (x: Stage1Batch, y: Stage1Batch) => x.label.localeCompare(y.label);

	const batchesByUnit = new Map<number, Stage1Batch[]>();
	const completed: Stage1BatchDone<T>[] = [];
	let tokens = 0;
	let reads = 0;
	let model: string | undefined;

	async function runBatch(bt: Stage1Batch): Promise<{ why: string; kind: HarnessFailureKind } | undefined> {
		const unit = bt.unit;
		const otherAreas = a.areas.filter((_, ai) => ai !== unit.area);
		const siblings = units.filter((x) => x.area === unit.area && x.index !== unit.index);
		const otherBatches = (batchesByUnit.get(unit.index) ?? []).filter((x) => x !== bt);
		const pre = await preReadBatchFiles(a.worktree, bt.paths, bt.diff).catch(() => ({ text: "", spans: [] }));
		bt.hostExcerpts = pre.spans;
		const input = [
			areaCount > 1 || otherAreas.length > 0
				? `This pull request is large, so it is reviewed in ${a.areas.length} areas by separate reviewers. Yours is area ${unit.area + 1} (named in the block below). Review your area's files in depth. Other reviewers cover the other areas, so don't review their files, but DO check how your area's changes interact with them (callers, contracts, shared state): read their files whenever a contract crosses the boundary using the repository file tree and caller/import index below.\n\n${untrusted("area", unit.areaName)}\n\nOther areas in this PR:\n${untrusted("other-areas", list(otherAreas))}`
				: "",
			siblings.length > 0
				? `Your area's diff is too large for one prompt, so it is split into ${unit.of} parts reviewed separately; yours is the part below (${untrusted("part", partName(unit))}). Review every line of your part, including files that also appear in other parts: those parts hold other hunks of the same files. Read the other parts' code whenever your part depends on it.\n\nThe other parts of your area:\n${untrusted("other-parts", list(siblings.map((x) => ({ name: partName(x), paths: x.paths }))))}`
				: "",
			otherBatches.length > 0
				? `Your part has too many files for one review, so its files are split into batches reviewed separately; yours is ${untrusted("batch", bt.label)}. Review your batch's files in depth; the other batches' files are someone else's, but read them whenever a contract crosses into them.\n\nThe other batches:\n${untrusted("other-batches", list(otherBatches.map((x) => ({ name: x.label, paths: x.paths }))))}`
				: "",
			`Changed files in your area (one per line):\n${untrusted("files", bt.paths.join("\n"))}`,
			untrusted("pr.title", a.title),
			untrusted("pr.body", a.body.slice(0, 8000)),
			commits ? `Commit messages of the reviewed commits:\n${untrusted("commits", commits)}` : "",
			excludeHint(a.exclude),
			unit.callers
				? `Pre-computed callers and dependencies for your files (exact repo-relative paths and line numbers; use read_file on these directly):\n${untrusted("callers", unit.callers)}`
				: "",
			unit.slice
				? `Interfaces that cross your area's boundary (approximate: static imports only; read both sides before concluding):\n${untrusted("interfaces", unit.slice)}`
				: "",
			unit.repoTree
				? `Repository file tree at HEAD (exact repo-relative paths; only pass known paths to read_file):\n${untrusted("repo-files", unit.repoTree)}`
				: "",
			pre.text
				? `Pre-read changed file context at HEAD (exact 1-based line numbers; do NOT waste turns re-reading these shown line ranges with read_file — jump straight to reading callers, dependencies, or lines outside these spans):\n${untrusted("changed-files", pre.text)}`
				: "",
			untrusted("diff", bt.diff),
		]
			.filter(Boolean)
			.join("\n\n");

		const r = await services().harnesses.run(
			runtime,
			{
				key: `${a.keyPrefix}-${sha16(a.keyPrefix, instructions, input)}`,
				role: a.role,
				instructions,
				input,
				worktree: a.worktree,
				schema: a.schema,
				...(a.maxTurns !== undefined ? { maxTurns: a.maxTurns } : {}),
				...(a.found ? { found: a.found } : {}),
			},
			context,
		);
		if (r.status !== "done") return { why: r.detail, kind: r.failureKind };
		tokens += r.tokens;
		reads += r.calls;
		model = `${r.harness}/${r.model}`;
		const done: Stage1BatchDone<T> = { batch: bt, result: r };
		completed.push(done);
		a.onBatchDone?.(done);
		return undefined;
	}

	const batches: Stage1Batch[] = [];
	for (const u of units) {
		const bs = await batchesOf(u);
		batchesByUnit.set(u.index, bs);
		batches.push(...bs);
	}
	let planned = batches.length;
	progressPlan(planned);

	const runAll = async (bs: readonly Stage1Batch[]) => {
		const failed: { bt: Stage1Batch; why: string; kind: HarnessFailureKind }[] = [];
		await pool(bs, parallel, async (bt) => {
			const err = await runBatch(bt);
			if (err) failed.push({ bt, ...err });
		});
		return failed.sort((x, y) => byLabel(x.bt, y.bt));
	};

	let pending = await runAll(batches);
	const retried = new Set<Stage1Batch>();
	for (let round = 0; round < 6 && pending.length; round++) {
		const again: Stage1Batch[] = [];
		const kept: typeof pending = [];
		for (const f of pending) {
			const shouldSplit = f.kind === "turn_limit" || f.kind === "timeout";
			const split = shouldSplit ? await halves(f.bt) : [];
			if (split.length > 0) {
				const live = batchesByUnit.get(f.bt.unit.index) ?? [];
				batchesByUnit.set(f.bt.unit.index, [...live.filter((x) => x !== f.bt), ...split].sort(byLabel));
				again.push(...split);
			} else if (!retried.has(f.bt)) {
				retried.add(f.bt);
				again.push(f.bt);
			} else {
				kept.push(f);
			}
		}
		if (again.length === 0) break;
		planned += again.length;
		progressPlan(planned);
		pending = [...kept, ...(await runAll(again))];
	}

	const unreadBy = new Map<number, { paths: string[]; why: string[] }>();
	for (const f of pending) {
		const u = unreadBy.get(f.bt.unit.index) ?? { paths: [], why: [] };
		u.paths.push(...f.bt.paths.filter((p) => !BINARY_FILE.test(p)));
		u.why.push(`${f.bt.label}: ${f.why}`);
		unreadBy.set(f.bt.unit.index, u);
	}
	for (const u of units) {
		const miss = unreadBy.get(u.index);
		unitReads[u.index] = miss
			? { failed: miss.why.join("; "), unread: [...new Set(miss.paths)].sort() }
			: { done: true };
	}

	const detail = pending
		.map((f) => `${f.bt.label}: ${f.why}`)
		.join("; ")
		.slice(0, 400);
	const status: Stage1RunOutcome<T>["status"] =
		pending.length &&
		(completed.length === 0 ||
			units.every((u) => unreadBy.get(u.index)?.paths.length === u.paths.filter((p) => !BINARY_FILE.test(p)).length))
			? "failed"
			: pending.length
				? "partial"
				: "done";

	return {
		status,
		...(detail ? { detail } : {}),
		completed,
		areas: areaCount,
		units: units.length,
		unitReads,
		tokens,
		reads,
		...(model ? { model } : {}),
	};
}

/** A unit's paths as batches of at most `per` readable files (binary files ride along in the first batch). */
export function planBatches(paths: readonly string[], per: number): string[][] {
	const binary = paths.filter((p) => BINARY_FILE.test(p));
	const text = paths.filter((p) => !BINARY_FILE.test(p));
	const cap = Math.max(1, per);
	if (text.length <= cap) return [[...paths]];
	const groups: string[][] = [];
	for (let i = 0; i < text.length; i += cap) groups.push(text.slice(i, i + cap));
	groups[0]?.push(...binary);
	return groups;
}

/** Split a batch's paths in two halves by readable files (none when ≤1 readable file). */
export function splitBatch(paths: readonly string[]): string[][] {
	const text = paths.filter((p) => !BINARY_FILE.test(p));
	if (text.length <= 1) return [];
	const mid = Math.ceil(text.length / 2);
	return [[...text.slice(0, mid), ...paths.filter((p) => BINARY_FILE.test(p))], text.slice(mid)];
}
