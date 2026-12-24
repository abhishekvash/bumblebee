/**
 * Composition root helpers & adapter registry for `src/harnesses/`.
 * Wires concrete adapters (`agy`, `pi-claude-code`, `pi-codex`), `Admission`, and `HarnessRunner` in one place for
 * `server.ts`, `local/review.ts`, and `cli.ts`.
 */
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { Config } from "../config/env.ts";
import { Admission } from "../models/admission.ts";
import { createAgyAdapter } from "./agy.ts";
import { loadHarnessesConfig, poolCapsFromConfig, withRoleConcurrencyOverrides } from "./config.ts";
import { createPiClaudeCodeAdapter, createPiCodexAdapter } from "./pi-adapter.ts";
import { type HarnessLogger, HarnessRunner } from "./runner.ts";
import type { HarnessAdapter, HarnessesConfig, HarnessKind, HarnessObserver, RoleName } from "./types.ts";

export type DefaultAdapterDeps = {
	readonly toolsDir?: string;
	readonly agyHome?: string;
	readonly models?: () => Promise<MutableModels> | MutableModels;
};

export function defaultAdapters(deps: DefaultAdapterDeps = {}): Record<HarnessKind, HarnessAdapter> {
	const models =
		deps.models ??
		(() => {
			throw new Error("in-process pi harness adapters require a models dependency");
		});
	return {
		agy: createAgyAdapter({
			...(deps.toolsDir ? { toolsDir: deps.toolsDir } : {}),
			...(deps.agyHome ? { agyHome: deps.agyHome } : {}),
		}),
		"pi-claude-code": createPiClaudeCodeAdapter({ models }),
		"pi-codex": createPiCodexAdapter({ models }),
	};
}

export type HarnessRuntimeOptions = {
	readonly config?: Pick<Config, "harnesses" | "toolsDir">;
	readonly configPath?: string;
	readonly harnessesConfig?: HarnessesConfig;
	readonly opusSlots?: number;
	readonly roleConcurrencyOverrides?: Readonly<Partial<Record<RoleName, number>>>;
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
	const cfg = opts.config;
	const configPath = opts.configPath ?? cfg?.harnesses.configPath;
	const userConfigPath = opts.configPath ? undefined : cfg?.harnesses.userConfigPath;
	const opusSlots = opts.opusSlots ?? cfg?.harnesses.opusSlots;
	const roleConcurrencyOverrides = opts.roleConcurrencyOverrides ?? cfg?.harnesses.roleConcurrencyOverrides;
	const toolsDir = opts.toolsDir ?? cfg?.toolsDir;
	const agyHome = opts.agyHome ?? cfg?.harnesses.agyHome;

	const baseConfig = opts.harnessesConfig ?? loadHarnessesConfig(configPath, userConfigPath);
	const harnessesConfig = withRoleConcurrencyOverrides(baseConfig, roleConcurrencyOverrides);
	const admission = new Admission({
		caps: poolCapsFromConfig(harnessesConfig, opusSlots),
	});
	const baseAdapters = defaultAdapters({
		...(toolsDir ? { toolsDir } : {}),
		...(agyHome ? { agyHome } : {}),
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
