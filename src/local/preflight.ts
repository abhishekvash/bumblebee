/**
 * What a local review needs that isn't there, found before anything runs:
 * scanner binaries, the offline OSV database, active harnesses from `harnesses.yml` (`agy`, `pi-claude-code`), and
 * `GEMINI_API_KEY` for Design Review's embeddings & decisions.
 *
 *   error: the review can't do what was asked (AI review with an unready core harness): it doesn't start;
 *   warn:  it runs, but part of it is missing; the report says so (a missing security scanner fails the gate closed).
 */
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { type Config, hostProcessEnv } from "../config/env.ts";
import { stage1Roles } from "../harnesses/config.ts";
import type { HarnessRunner } from "../harnesses/runner.ts";
import type { RoleName } from "../harnesses/types.ts";
import { binResolver, osvDbStatus } from "../scanners/registry.ts";

export type Problem = { level: "error" | "warn"; what: string; fix: string };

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

/** `name` resolved like the scanners resolve it (tools dir, then PATH), or undefined when it is nowhere. */
export function findBin(name: string, toolsDir?: string): string | undefined {
	if (isAbsolute(name) || name.includes("/")) return runnable(name) ? name : undefined;
	const bin = binResolver(toolsDir)(name);
	if (bin !== name) return bin;
	// the PATH tools actually run with (absolute entries only), and only something that can run
	for (const dir of hostProcessEnv().sanitizedPath.split(":")) {
		if (!dir) continue;
		const p = join(dir, name);
		if (runnable(p)) return p;
	}
	return undefined;
}

function runnable(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export async function preflight(
	config: Config,
	harnesses: HarnessRunner,
	o: { ai: boolean; models?: MutableModels },
): Promise<Problem[]> {
	const problems: Problem[] = [];
	const tools = config.toolsDir;
	for (const name of SECURITY_SCANNERS)
		if (!findBin(name, tools))
			problems.push({
				level: "warn",
				what: `security scanner \`${name}\` not found: the merge gate fails closed (scanner incomplete)`,
				fix: "install it on PATH, or put it in the checkout's .tools/ (or BB_TOOLS_DIR)",
			});
	const osv = osvDbStatus(config.paths.osvDb);
	if (!osv.ready || osv.stale)
		problems.push({
			level: "warn",
			what: osv.ready
				? `the offline OSV database is ${osv.ageHours}h old: a lockfile change fails the gate`
				: "the offline OSV database is missing: a lockfile change fails the gate",
			fix: "run `node src/cli.ts refresh-osv` (~260 MB)",
		});
	if (!o.ai) return problems;

	const activeStage1 = stage1Roles(harnesses.config);
	const coreSet = new Set<RoleName>([...activeStage1, ...NON_STAGE1_CORE_ROLES]);
	const localRoles: RoleName[] = [...new Set<RoleName>([...activeStage1, ...NON_STAGE1_LOCAL_ROLES])];
	const checks = await harnesses.checkReadiness(localRoles, tools, o.models);
	for (const c of checks) {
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
			fix: "set GEMINI_API_KEY (or GOOGLE_API_KEY)",
		});
	}
	return problems;
}
