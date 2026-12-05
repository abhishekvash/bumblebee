/**
 * Composition root helpers & adapter registry for `src/harnesses/`.
 * Wires concrete adapters (`agy`, `pi-claude-code`), `Admission`, and `HarnessRunner` in one place for
 * `server.ts`, `local/review.ts`, and `cli.ts`.
 */
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { Admission } from "../models/admission.ts";
import { createAgyAdapter } from "./agy.ts";
import { loadHarnessesConfig, poolCapsFromConfig } from "./config.ts";
import { createPiClaudeCodeAdapter } from "./pi-adapter.ts";
import { type HarnessLogger, HarnessRunner } from "./runner.ts";
import type { HarnessAdapter, HarnessesConfig, HarnessKind, HarnessObserver } from "./types.ts";

export type DefaultAdapterDeps = {
	readonly toolsDir?: string;
	readonly agyHome?: string;
	readonly models?: () => Promise<MutableModels> | MutableModels;
};

export function defaultAdapters(deps: DefaultAdapterDeps = {}): Record<HarnessKind, HarnessAdapter> {
	return {
		agy: createAgyAdapter({
			...(deps.toolsDir ? { toolsDir: deps.toolsDir } : {}),
			...(deps.agyHome ? { agyHome: deps.agyHome } : {}),
		}),
		"pi-claude-code": createPiClaudeCodeAdapter({
			models:
				deps.models ??
				(() => {
					throw new Error("pi-claude-code adapter requires a models dependency");
				}),
		}),
	};
}

export type HarnessRuntimeOptions = {
	readonly configPath?: string;
	readonly harnessesConfig?: HarnessesConfig;
	readonly opusSlots?: number;
	readonly toolsDir?: string;
	readonly agyHome?: string;
	readonly models?: () => Promise<MutableModels> | MutableModels;
	readonly adapters?: Partial<Record<HarnessKind, HarnessAdapter>>;
	readonly observer?: HarnessObserver;
	readonly logger?: HarnessLogger;
};

/** Build `harnessesConfig`, `Admission`, and `HarnessRunner` with injected adapter dependencies. */
export function createHarnessRuntime(opts: HarnessRuntimeOptions = {}): {
	readonly harnessesConfig: HarnessesConfig;
	readonly admission: Admission;
	readonly harnesses: HarnessRunner;
} {
	const harnessesConfig = opts.harnessesConfig ?? loadHarnessesConfig(opts.configPath);
	const admission = new Admission({
		caps: poolCapsFromConfig(harnessesConfig, opts.opusSlots),
	});
	const baseAdapters = defaultAdapters({
		...(opts.toolsDir ? { toolsDir: opts.toolsDir } : {}),
		...(opts.agyHome ? { agyHome: opts.agyHome } : {}),
		...(opts.models ? { models: opts.models } : {}),
	});
	const harnesses = new HarnessRunner(
		harnessesConfig,
		admission,
		{ ...baseAdapters, ...opts.adapters },
		opts.observer,
		opts.logger,
	);
	return { harnessesConfig, admission, harnesses };
}
