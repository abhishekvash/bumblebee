/**
 * Work a review that stopped for an unavailable model hands to the review queued to replace it, so the re-review
 * doesn't pay again for what was finished: whole stage-1 stages (focused checks, design review, precision, hunt) and
 * every finished harness run (a stage-1 unit, a verifier chunk, the consolidator: by their content-hashed keys, so a
 * changed input or harnesses.yml edit never matches).
 *
 *   stopping:  const c = await collect(runtime, context);  …  await save(tx, pr, scope, c);
 *   re-review: const c = await load(runtime, pr, scope, context);  await use(runtime.taskId, c, () => runStages(…));
 *
 * `HarnessRunner` calls `remember` for each finished run and `carriedSubagent` before starting one. Outside `use`,
 * lookups find nothing.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import type { PrKey } from "../core/pr-key.ts";
import { StageCarryDoc, SubagentDoneDoc } from "./docs.ts";
import type { AnyRuntime } from "./util.ts";

/** What must match for carried work to apply: the same code, policy, plan, and review scope. */
export type CarryScope = {
	generation: number;
	headSha: string;
	deltaFrom: string;
	configSha: string;
	aiOn: boolean;
	forced: boolean;
	planDigest?: string;
};

export type Carried = {
	/** Stage name → its stored output, as the stage memo stores it. */
	stages: Record<string, string>;
	subagents: Record<string, JsonObject>;
	/** Optional plan digest for local runs so carried stage outputs are only reused for a matching plan. */
	planDigest?: string;
};

/** Stage-1 stages whose whole output carries across retries. */
const WHOLE_STAGES = ["checks", "design", "hunt", "precision"] as const;

const scopeKey = (s: CarryScope) =>
	JSON.stringify({
		aiOn: s.aiOn,
		forced: s.forced,
		...(s.planDigest ? { planDigest: s.planDigest } : {}),
	});

/** A finished harness run of this task (called by `HarnessRunner`). */
export async function remember(runtime: AnyRuntime, key: string, result: JsonObject, context: Context): Promise<void> {
	await runtime.commit(async (tx: Tx) => {
		(await tx.doc(SubagentDoneDoc, runtime.taskId, "runs", null)).results[key] = result;
		return undefined;
	}, context);
}

/**
 * Everything this task finished: its whole stage-1 stages (read through `stageOutput`, the task's own stage store)
 * and its finished harness runs.
 */
export async function collect(
	runtime: AnyRuntime,
	a: { stageOutput: (name: string) => Promise<string | undefined> },
	context: Context,
): Promise<Carried> {
	const stages: Record<string, string> = {};
	for (const name of WHOLE_STAGES) {
		const out = await a.stageOutput(name).catch(() => undefined);
		if (out) stages[name] = out;
	}
	const runs = await runtime.snapshot(SubagentDoneDoc, runtime.taskId, "runs", context).catch(() => undefined);
	return { stages, subagents: { ...runs?.results } };
}

/**
 * `next` on top of `prev`: a review that picked up carried work and stopped again before reaching all of it must not
 * drop what it never got to.
 */
export function merge(prev: Carried | undefined, next: Carried): Carried {
	if (!prev) return next;
	const samePlan = !prev.planDigest || !next.planDigest || prev.planDigest === next.planDigest;
	return {
		stages: samePlan ? { ...prev.stages, ...next.stages } : { ...next.stages },
		subagents: { ...prev.subagents, ...next.subagents },
		...((next.planDigest ?? prev.planDigest) ? { planDigest: next.planDigest ?? prev.planDigest } : {}),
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
	const kept = same ? merge({ stages: doc.stages ?? {}, subagents: doc.subagents ?? {} }, c) : c;
	c = kept;
	doc.generation = scope.generation;
	doc.headSha = scope.headSha;
	doc.deltaFrom = scope.deltaFrom;
	doc.configSha = scope.configSha;
	doc.scope = scopeKey(scope);
	if (scope.planDigest !== undefined) doc.planDigest = scope.planDigest;
	doc.stages = c.stages;
	doc.subagents = c.subagents;
	doc.ocr = null;
}

/** What was kept for a re-review in `scope`, or nothing (another head, delta, policy, plan, or scope). */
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
	return { stages: c.stages, subagents: c.subagents ?? {} };
}

/** Carried subagents only for a PR generation + headSha, usable during `prepare` (e.g. `plan_group`) before planDigest exists. */
export async function loadSubagentsForHead(
	runtime: AnyRuntime,
	pr: PrKey,
	at: { generation: number; headSha: string },
	context: Context,
): Promise<Carried | undefined> {
	const c = await runtime.snapshot(StageCarryDoc, pr, context);
	if (!c || c.generation !== at.generation || c.headSha !== at.headSha) return undefined;
	if (!c.subagents || Object.keys(c.subagents).length === 0) return undefined;
	return { stages: {}, subagents: c.subagents };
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

/** Run `fn` with `c` available to this task's harness runs. */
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
