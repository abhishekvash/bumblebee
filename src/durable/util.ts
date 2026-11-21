import type { Context } from "@earendil-works/chord/context";
import type { TaskRuntime, Tx } from "@earendil-works/pi-durable";

/** Erased task runtime for helpers shared across task types (preserves method signatures without per-file `any`). */
// biome-ignore lint/suspicious/noExplicitAny: task runtime generics vary per task
export type AnyRuntime = TaskRuntime<any, any, any, any>;

/**
 * A task's `runtime.commit` callback must return the next task state (or undefined). To get a value out of a
 * commit (e.g. a created conversation id), capture it in a closure; it is only read after the commit is stored.
 */
export async function commitValue<T>(
	runtime: AnyRuntime,
	change: (tx: Tx) => Promise<T>,
	context: Context,
): Promise<T> {
	let value: T | undefined;
	let set = false;
	await runtime.commit(async (tx: Tx) => {
		value = await change(tx);
		set = true;
		return undefined;
	}, context);
	if (!set) throw new Error("commit did not run");
	return value as T;
}
