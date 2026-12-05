/**
 * What a local review needs that isn't there, found before anything runs:
 * scanner binaries, the offline OSV database, active harnesses from `harnesses.yml` (`agy`, `pi-claude-code`), and
 * `GEMINI_API_KEY` for Design Review's embeddings & decisions.
 *
 *   error: the review can't do what was asked (AI review with an unready core harness): it doesn't start;
 *   warn:  it runs, but part of it is missing; the report says so (a missing security scanner fails the gate closed).
 */
import { type Config, hostProcessEnv } from "../config/env.ts";
import { findBin } from "../core/bin.ts";
import { stage1Roles } from "../harnesses/config.ts";
import type { HarnessRunner } from "../harnesses/runner.ts";
import type { RoleName } from "../harnesses/types.ts";
import { osvDbStatus } from "../scanners/registry.ts";

export { findBin };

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

export async function preflight(config: Config, harnesses: HarnessRunner, o: { ai: boolean }): Promise<Problem[]> {
	const problems: Problem[] = [];
	const tools = config.toolsDir;
	const searchPath = hostProcessEnv().sanitizedPath;
	for (const name of SECURITY_SCANNERS)
		if (!findBin(name, tools, searchPath))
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
	const checks = await harnesses.checkReadiness(localRoles);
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
