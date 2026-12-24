/**
 * Makes "run bumblebee review" work in coding agents: links the checkout's `skills/bumblebee-review` into the
 * directories Claude Code (`~/.claude/skills`) and Codex (`~/.agents/skills`) read. A link, so an update to the
 * checkout updates the skill. Something else already at that path is reported, never replaced.
 */
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hostProcessEnv } from "../config/env.ts";
import { ROOT } from "../runtime.ts";

const SKILL = "bumblebee-review";

export type SkillInstall = { readonly agent: string; readonly path: string; readonly linked: boolean };

function link(source: string, path: string): boolean {
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (existing && !existing.isSymbolicLink()) return false;
	if (existing) {
		if (readlinkSync(path) === source) return true;
		unlinkSync(path);
	}
	symlinkSync(source, path);
	return true;
}

export function installAgentSkill(home: string = hostProcessEnv().home): SkillInstall[] {
	const source = join(ROOT, "skills", SKILL);
	return [
		{ agent: "Claude Code", dir: join(home, ".claude", "skills") },
		{ agent: "Codex", dir: join(home, ".agents", "skills") },
	].map(({ agent, dir }) => {
		mkdirSync(dir, { recursive: true });
		const path = join(dir, SKILL);
		return { agent, path, linked: link(source, path) };
	});
}
