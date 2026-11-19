/** Design check (M7). Replaced in step 17. */
import type { Context } from "@earendil-works/chord/context";
import type { Prepared } from "../../review/pipeline.ts";
// biome-ignore lint/suspicious/noExplicitAny: runtime generics
export async function runDesignCheck(_runtime: any, _p: Prepared, _context: Context) {
	return { status: "disabled" as const, detail: "not installed yet", findings: [] };
}
