/**
 * Local setup inspection, preflight checks, structured status, and local OSV DB refresh.
 * Single owner for CLI `status` / `refresh-osv`, `reviewLocal()` preflight, and TUI health views.
 */
import { join } from "node:path";
import { type Config, hostProcessEnv, loadLocalConfig } from "../config/env.ts";
import { findBin } from "../core/bin.ts";
import { stage1Roles } from "../harnesses/config.ts";
import { createHarnessRuntime } from "../harnesses/registry.ts";
import type { HarnessRunner } from "../harnesses/runner.ts";
import type { HarnessesConfig, HarnessKind, RoleName } from "../harnesses/types.ts";
import { createBumblebeeModels } from "../models/index.ts";
import { ROOT } from "../runtime.ts";
import { refreshOsvDb } from "../scanners/osv.ts";
import { binResolver, osvDbStatus } from "../scanners/registry.ts";
import type { Problem } from "./types.ts";

export { findBin };
export type { Problem };

type OsvDbStatus = ReturnType<typeof osvDbStatus>;

const SECURITY_SCANNERS = ["betterleaks", "opengrep", "osv-scanner"] as const;
const NON_STAGE1_CORE_ROLES: readonly RoleName[] = ["verify", "consolidate"];
const NON_STAGE1_LOCAL_ROLES: readonly RoleName[] = [
	"plan_group",
	"design",
	"check",
	"check_deep",
	"verify",
	"consolidate",
];

/** Every role a local review can run. */
export const localRoles = (cfg: HarnessesConfig): RoleName[] => [
	...new Set<RoleName>([...stage1Roles(cfg), ...NON_STAGE1_LOCAL_ROLES]),
];

export type LocalStatusReport = {
	mode: "local";
	installRoot: string;
	toolsDir?: string;
	harnessesConfig: string;
	userHarnessesConfig?: string;
	scanners: { name: (typeof SECURITY_SCANNERS)[number]; found: boolean }[];
	harnesses: {
		kind: HarnessKind;
		pool: string;
		concurrency: number;
		ready: boolean;
		detail?: string;
		fix?: string;
	}[];
	roles: Record<
		string,
		{
			harness: HarnessKind;
			model?: string;
			effort: string;
			stage1?: boolean;
		}
	>;
	keys: { gemini: boolean };
	osvDb: OsvDbStatus;
	problems: Problem[];
};

/** Single unified local readiness evaluator shared by `preflight()` and `localStatus()`. */
async function evaluateLocalReadiness(config: Config, harnesses: HarnessRunner, o: { ai: boolean }) {
	const problems: Problem[] = [];
	const tools = config.toolsDir;
	const searchPath = hostProcessEnv().sanitizedPath;
	const scanners = SECURITY_SCANNERS.map((name) => {
		const found = Boolean(findBin(name, tools, searchPath));
		if (!found) {
			problems.push({
				level: "warn",
				what: `security scanner \`${name}\` not found: the merge gate fails closed (scanner incomplete)`,
				fix: `run \`bumblebee setup\`, or install \`${name}\` on PATH`,
			});
		}
		return { name, found };
	});
	// a missing or stale DB is no problem here: a review that needs it refreshes it first (reviewLocal's `refreshOsv`)
	const osvDb = osvDbStatus(config.paths.osvDb);
	if (!o.ai) return { scanners, osvDb, readiness: [], problems };

	if (!findBin("rg", undefined, searchPath)) {
		problems.push({
			level: "warn",
			what: "ripgrep (`rg`) not found: reviewers can't search the repository",
			fix: "install ripgrep (macOS: `brew install ripgrep`)",
		});
	}
	const coreSet = new Set<RoleName>([...stage1Roles(harnesses.config), ...NON_STAGE1_CORE_ROLES]);
	const readiness = await harnesses.checkReadiness(localRoles(harnesses.config));
	for (const c of readiness) {
		if (c.status.ok) continue;
		const isCore = c.roles.some((r) => coreSet.has(r));
		problems.push({
			level: isCore ? "error" : "warn",
			what: `harness \`${c.harness}\` (roles: ${c.roles.join(", ")}): ${c.status.what}`,
			fix: `${c.status.fix}${isCore ? "; or pass --no-ai" : ""}`,
		});
	}

	if (!config.embed.apiKey) {
		problems.push({
			level: "warn",
			what: "GEMINI_API_KEY isn't set: design review runs without the codebase embedding index or triage/screen classifier",
			fix: "run `bumblebee setup`, or set GEMINI_API_KEY (or GOOGLE_API_KEY)",
		});
	}
	return { scanners, osvDb, readiness, problems };
}

export async function preflight(config: Config, harnesses: HarnessRunner, o: { ai: boolean }): Promise<Problem[]> {
	const { problems } = await evaluateLocalReadiness(config, harnesses, o);
	return problems;
}

/** Single shared local readiness inspection for CLI `status` and TUI setup health. */
export async function localStatus(config: Config = loadLocalConfig()): Promise<LocalStatusReport> {
	const { harnessesConfig, harnesses } = createHarnessRuntime({
		config,
		models: () => createBumblebeeModels(config),
	});
	const { scanners, osvDb, readiness, problems } = await evaluateLocalReadiness(config, harnesses, { ai: true });

	return {
		mode: "local",
		installRoot: ROOT,
		...(config.toolsDir ? { toolsDir: config.toolsDir } : {}),
		harnessesConfig: harnessesConfig.sourcePath ?? "defaults",
		...(harnessesConfig.userPath ? { userHarnessesConfig: harnessesConfig.userPath } : {}),
		scanners,
		harnesses: readiness.map((r) => ({
			kind: r.harness,
			pool: harnessesConfig.harnesses[r.harness].pool,
			concurrency: harnessesConfig.harnesses[r.harness].concurrency,
			ready: r.status.ok,
			...(r.status.ok ? {} : { detail: r.status.what, fix: r.status.fix }),
		})),
		roles: Object.fromEntries(
			Object.entries(harnessesConfig.roles).map(([role, cfg]) => [
				role,
				{
					harness: cfg.harness,
					...(cfg.model ? { model: cfg.model } : {}),
					effort: cfg.effort,
					...(cfg.stage1 ? { stage1: true } : {}),
				},
			]),
		),
		keys: {
			gemini: Boolean(config.embed.apiKey),
		},
		osvDb,
		problems,
	};
}

/** Refresh the local offline OSV database (`~/.local/share/bumblebee/osv-db`). */
export async function refreshLocalOsvDb(
	config: Config = loadLocalConfig(),
	signal?: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
	return refreshOsvDb(
		binResolver(config.toolsDir)("osv-scanner"),
		config.paths.osvDb,
		join(ROOT, "rules", "osv-probe"),
		signal,
	);
}
