/**
 * Registry mapping `HarnessKind` to concrete `HarnessAdapter` implementations.
 * Adding a new harness (e.g. `acp`, `opencode`) registers one entry here.
 */
import { agyAdapter } from "./agy.ts";
import { piClaudeCodeAdapter } from "./pi-adapter.ts";
import type { HarnessAdapter, HarnessKind } from "./types.ts";

export function defaultAdapters(): Record<HarnessKind, HarnessAdapter> {
	return {
		agy: agyAdapter,
		"pi-claude-code": piClaudeCodeAdapter,
	};
}
