/**
 * Work a review that stopped for an unavailable model hands to the review queued to replace it, so the re-review
 * doesn't pay again for what was finished: whole stages (focused checks, design review, the hunter), every finished
 * subagent run (a hunter unit, a verifier chunk, the consolidator: by their content-hashed keys, so a changed input
 * never matches) and OCR's result. The one place that knows what is carried, under which conditions, and how a
 * task gets it back.
 *
 *   stopping:  const c = await collect(runtime, context);  …  await save(tx, pr, scope, c);
 *   re-review: const c = await load(runtime, pr, scope, context);  await use(runtime.taskId, c, () => runStages(…));
 *
 * `runSubagent` calls `remember` for each finished run and `carriedSubagent` before starting one; `ocrStage` calls
 * `carriedOcr`. Outside `use`, both find nothing.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import type { PrKey } from "../core/pr-key.ts";
import { StageCarryDoc, SubagentDoneDoc } from "./docs.ts";
import type { AnyRuntime } from "./util.ts";

/** What must match for carried work to apply: the same code, policy and review scope. */
export type CarryScope = {
	generation: number;
	headSha: string;
	deltaFrom: string;
	configSha: string;
	aiOn: boolean;
	forced: boolean;
};

export type Carried = {
	/** Stage name → its stored output, as the stage memo stores it. */
	stages: Record<string, string>;
	subagents: Record<string, JsonObject>;
	ocr: JsonObject | null;
};

/** Stage-1 stages whose whole output carries (independent of OCR, which is what usually ran out). */
const WHOLE_STAGES = ["checks", "design", "hunt"] as const;

const scopeKey = (s: CarryScope) => JSON.stringify({ aiOn: s.aiOn, forced: s.forced });

/** A finished subagent run of this task (called by `runSubagent`). */
export async function remember(runtime: AnyRuntime, key: string, result: JsonObject, context: Context): Promise<void> {
	await runtime.commit(async (tx: Tx) => {
		(await tx.doc(SubagentDoneDoc, runtime.taskId, "runs", null)).results[key] = result;
		return undefined;
	}, context);
}

/**
 * Everything this task finished: its whole stage-1 stages (read through `stageOutput`, the task's own stage store),
 * its finished subagent runs, and OCR's result (under `ocrKey`).
 */
export async function collect(
	runtime: AnyRuntime,
	a: { stageOutput: (name: string) => Promise<string | undefined>; ocrKey: string },
	context: Context,
): Promise<Carried> {
	const stages: Record<string, string> = {};
	for (const name of WHOLE_STAGES) {
		const out = await a.stageOutput(name).catch(() => undefined);
		if (out) stages[name] = out;
	}
	const runs = await runtime.snapshot(SubagentDoneDoc, runtime.taskId, "runs", context).catch(() => undefined);
	const ocr = await runtime.memo<JsonObject>(a.ocrKey, context).catch(() => undefined);
	return { stages, subagents: { ...runs?.results }, ocr: ocr ?? null };
}

/**
 * `next` on top of `prev`: a review that picked up carried work and stopped again before reaching all of it must not
 * drop what it never got to.
 */
export function merge(prev: Carried | undefined, next: Carried): Carried {
	if (!prev) return next;
	return {
		stages: { ...prev.stages, ...next.stages },
		subagents: { ...prev.subagents, ...next.subagents },
		ocr: next.ocr ?? prev.ocr,
	};
}

/** Keep `c` for the re-review of `pr` (inside the commit that schedules it), on top of what was kept for this scope. */
export async function save(tx: Tx, pr: PrKey, scope: CarryScope, c: Carried): Promise<void> {
	const doc = await tx.doc(StageCarryDoc, pr, null);
	const same =
		doc.generation === scope.generation &&
		doc.headSha === scope.headSha &&
		doc.deltaFrom === scope.deltaFrom &&
		doc.configSha === scope.configSha &&
		doc.scope === scopeKey(scope);
	const kept = same ? merge({ stages: doc.stages ?? {}, subagents: doc.subagents ?? {}, ocr: doc.ocr ?? null }, c) : c;
	c = kept;
	doc.generation = scope.generation;
	doc.headSha = scope.headSha;
	doc.deltaFrom = scope.deltaFrom;
	doc.configSha = scope.configSha;
	doc.scope = scopeKey(scope);
	doc.stages = c.stages;
	doc.subagents = c.subagents;
	doc.ocr = c.ocr;
}

/** What was kept for a re-review in `scope`, or nothing (another head, delta, policy or scope). */
export async function load(
	runtime: AnyRuntime,
	pr: PrKey,
	scope: CarryScope,
	context: Context,
): Promise<Carried | undefined> {
	const c = await runtime.snapshot(StageCarryDoc, pr, context);
	if (!c || c.generation !== scope.generation || c.headSha !== scope.headSha) return undefined;
	if (c.deltaFrom !== scope.deltaFrom || c.configSha !== scope.configSha || c.scope !== scopeKey(scope))
		return undefined;
	return { stages: c.stages, subagents: c.subagents ?? {}, ocr: c.ocr ?? null };
}

/** Drop what was kept for `pr` (a review that used it finished). */
export async function clear(tx: Tx, pr: PrKey): Promise<void> {
	const doc = await tx.doc(StageCarryDoc, pr, null);
	doc.stages = {};
	doc.subagents = {};
	doc.ocr = null;
}

/** Carried work being reused, by task (in-process: only while that task's phase runs `use`). */
const live = new Map<string, Carried>();

/** Run `fn` with `c` available to this task's subagents and OCR stage. */
export async function use<T>(taskId: unknown, c: Carried | undefined, fn: () => Promise<T>): Promise<T> {
	if (!c) return fn();
	const id = String(taskId);
	live.set(id, c);
	try {
		return await fn();
	} finally {
		live.delete(id);
	}
}

export function carriedSubagent(taskId: unknown, key: string): JsonObject | undefined {
	return live.get(String(taskId))?.subagents[key];
}

export function carriedOcr(taskId: unknown): JsonObject | undefined {
	return live.get(String(taskId))?.ocr ?? undefined;
}
