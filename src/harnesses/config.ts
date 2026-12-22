/**
 * Loader and validator for `harnesses.yml` (operator-owned config, never read from reviewed PRs).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { MODEL_DEFAULTS, THINKING_LEVELS } from "../config/constants.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
import {
	HARNESS_KINDS,
	type HarnessEntry,
	type HarnessesConfig,
	type HarnessKind,
	type ResolvedRoleHarness,
	ROLE_NAMES,
	type RoleHarnessConfig,
	type RoleName,
} from "./types.ts";

const HarnessKindEnum = z.enum(HARNESS_KINDS);
const ThinkingEnum = z.enum(THINKING_LEVELS);

const HarnessEntrySchema = z.object({
	bin: z.string().min(1).optional(),
	pool: z.string().min(1).optional(),
	concurrency: z.number().int().min(1).optional(),
	timeoutMin: z.number().int().min(1).optional(),
});

const RoleEntrySchema = z.object({
	harness: HarnessKindEnum,
	model: z.string().min(1).optional(),
	effort: ThinkingEnum.default(MODEL_DEFAULTS.defaultEffort),
	stage1: z.boolean().optional(),
	concurrency: z.number().int().min(1).optional(),
});

const HarnessesFileSchema = z.object({
	harnesses: z.record(z.string(), HarnessEntrySchema).optional(),
	roles: z.record(z.string(), RoleEntrySchema).optional(),
});

export const DEFAULT_HARNESS_ENTRIES: Record<HarnessKind, HarnessEntry> = {
	agy: { bin: "agy", pool: "antigravity", concurrency: MODEL_DEFAULTS.poolCaps.antigravity ?? 8, timeoutMin: 15 },
	"pi-claude-code": { pool: "claude", concurrency: MODEL_DEFAULTS.poolCaps.claude ?? 6, timeoutMin: 20 },
	"pi-codex": { pool: "openai", concurrency: MODEL_DEFAULTS.poolCaps.openai ?? 4, timeoutMin: 20 },
};

const DEFAULT_MODELS: Record<HarnessKind, string> = {
	agy: MODEL_DEFAULTS.agyModel,
	"pi-claude-code": MODEL_DEFAULTS.opusModel,
	"pi-codex": MODEL_DEFAULTS.codexModel,
};

export const DEFAULT_ROLE_CONFIGS: Record<RoleName, RoleHarnessConfig> = {
	plan_group: { harness: "agy", model: MODEL_DEFAULTS.agyModel, effort: "high" },
	precision: { harness: "agy", stage1: true, model: MODEL_DEFAULTS.agyModel, effort: "high" },
	hunt: { harness: "pi-claude-code", stage1: true, model: MODEL_DEFAULTS.opusModel, effort: "high" },
	design: { harness: "agy", model: MODEL_DEFAULTS.agyModel, effort: "high" },
	check: { harness: "pi-claude-code", model: MODEL_DEFAULTS.opusModel, effort: "high", concurrency: 3 },
	check_deep: { harness: "pi-claude-code", model: MODEL_DEFAULTS.opusModel, effort: "high", concurrency: 3 },
	verify: { harness: "pi-claude-code", model: MODEL_DEFAULTS.opusModel, effort: "high" },
	recheck: { harness: "agy", model: MODEL_DEFAULTS.agyModel, effort: "high" },
	consolidate: { harness: "pi-claude-code", model: MODEL_DEFAULTS.opusModel, effort: "high" },
	describe: { harness: "agy", model: MODEL_DEFAULTS.agyModel, effort: "high" },
	atlas: { harness: "agy", model: MODEL_DEFAULTS.agyModel, effort: "high" },
	reply: { harness: "pi-claude-code", model: MODEL_DEFAULTS.opusModel, effort: "high" },
};

export function defaultHarnessesConfig(): HarnessesConfig {
	const harnesses = { ...DEFAULT_HARNESS_ENTRIES };
	const roles = { ...DEFAULT_ROLE_CONFIGS };
	return { harnesses, roles, digest: computeDigest(harnesses, roles) };
}

function computeDigest(
	harnesses: Readonly<Record<HarnessKind, HarnessEntry>>,
	roles: Readonly<Record<RoleName, RoleHarnessConfig>>,
): string {
	return createHash("sha256").update(JSON.stringify({ harnesses, roles })).digest("hex").slice(0, 16);
}

/**
 * Load `harnesses.yml` from `explicitPath` (if provided) or `<ROOT>/harnesses.yml`.
 * Throws on invalid YAML or schema errors when the file exists; falls back to defaults when no explicit path is set
 * and the default file is absent.
 */
export function loadHarnessesConfig(explicitPath?: string): HarnessesConfig {
	const path = explicitPath ?? join(REPO_ROOT, "harnesses.yml");
	if (!existsSync(path)) {
		if (explicitPath) throw new Error(`BB_HARNESS_CONFIG file not found: ${explicitPath}`);
		return defaultHarnessesConfig();
	}
	const raw: unknown = parseYaml(readFileSync(path, "utf8")) ?? {};
	const parsed = HarnessesFileSchema.parse(raw);

	const harnesses: Record<HarnessKind, HarnessEntry> = { ...DEFAULT_HARNESS_ENTRIES };
	for (const [k, v] of Object.entries(parsed.harnesses ?? {})) {
		const kind = HarnessKindEnum.parse(k);
		const base = DEFAULT_HARNESS_ENTRIES[kind];
		harnesses[kind] = {
			...((v.bin ?? base.bin) ? { bin: v.bin ?? base.bin } : {}),
			pool: v.pool ?? base.pool,
			concurrency: v.concurrency ?? base.concurrency,
			...((v.timeoutMin ?? base.timeoutMin) ? { timeoutMin: v.timeoutMin ?? base.timeoutMin } : {}),
		};
	}

	const roles: Record<RoleName, RoleHarnessConfig> = { ...DEFAULT_ROLE_CONFIGS };
	const knownRoles = new Set<string>(ROLE_NAMES);
	for (const [k, v] of Object.entries(parsed.roles ?? {})) {
		if (!knownRoles.has(k)) throw new Error(`harnesses.yml: unknown role "${k}"`);
		const role = k as RoleName;
		roles[role] = {
			harness: v.harness,
			...(v.model !== undefined ? { model: v.model } : {}),
			effort: v.effort,
			...(v.stage1 !== undefined ? { stage1: v.stage1 } : {}),
			...(v.concurrency !== undefined ? { concurrency: v.concurrency } : {}),
		};
	}

	return {
		harnesses,
		roles,
		digest: computeDigest(harnesses, roles),
		sourcePath: path,
	};
}

export function resolveRole(cfg: HarnessesConfig, role: RoleName): ResolvedRoleHarness {
	const r = cfg.roles[role];
	const h = cfg.harnesses[r.harness];
	const model = r.model ?? DEFAULT_MODELS[r.harness];
	return {
		role,
		harness: r.harness,
		pool: h.pool,
		...(h.bin ? { bin: h.bin } : {}),
		model,
		effort: r.effort,
		concurrency: r.concurrency ?? h.concurrency,
		timeoutMin: h.timeoutMin ?? 15,
		cacheKey: `${r.harness}/${model}@${r.effort}`,
	};
}

/** Roles marked `stage1: true` in `harnesses.yml` (run in parallel per chunk during Stage 1). */
export function stage1Roles(cfg: HarnessesConfig): RoleName[] {
	return ROLE_NAMES.filter((r) => cfg.roles[r].stage1 === true);
}

/** Apply optional per-role concurrency overrides (e.g. legacy env vars) onto a loaded `HarnessesConfig`. */
export function withRoleConcurrencyOverrides(
	cfg: HarnessesConfig,
	overrides?: Readonly<Partial<Record<RoleName, number>>>,
): HarnessesConfig {
	if (!overrides) return cfg;
	const entries = Object.entries(overrides).filter((e): e is [RoleName, number] => e[1] !== undefined);
	if (entries.length === 0) return cfg;
	const roles: Record<RoleName, RoleHarnessConfig> = { ...cfg.roles };
	for (const [role, concurrency] of entries) {
		roles[role] = { ...roles[role], concurrency };
	}
	return {
		...cfg,
		roles,
		digest: computeDigest(cfg.harnesses, roles),
	};
}

/** Concurrency caps by quota pool (`claude`, `openai`, `antigravity`, ...), honoring `BB_OPUS_SLOTS` override for `claude`. */
export function poolCapsFromConfig(cfg: HarnessesConfig, opusSlots?: number): Record<string, number> {
	const caps: Record<string, number> = { ...MODEL_DEFAULTS.poolCaps };
	for (const entry of Object.values(cfg.harnesses)) {
		caps[entry.pool] = entry.concurrency;
	}
	if (opusSlots !== undefined) caps.claude = opusSlots;
	return caps;
}
