import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Tx } from "@earendil-works/pi-durable";

/**
 * A task's `runtime.commit` callback must return the next task state (or undefined). To get a value out of a
 * commit (e.g. a created conversation id), capture it in a closure; it is only read after the commit is stored.
 */
// biome-ignore lint/suspicious/noExplicitAny: runtime generics
export async function commitValue<T>(runtime: any, change: (tx: Tx) => Promise<T>, context: Context): Promise<T> {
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

/** Deep-copy to plain JSON (drops undefined, functions, Sets) before storing in a document. */
export function toJson<T>(value: T): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}
