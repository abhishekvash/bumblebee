/**
 * `bumblebee update`: fast-forwards the checkout, then runs its `./setup --yes` in a new process, so the steps that
 * follow the pull (dependencies, vendored build, scanners, skill) are the new version's.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { hostProcessEnv } from "../config/env.ts";
import { ROOT } from "../runtime.ts";

export function updateBumblebee(): boolean {
	// the Node running this one first: the caller's directory may pin an older one
	const path = `PATH=${dirname(process.execPath)}:${hostProcessEnv().path}`;
	const step = (cmd: string, args: readonly string[]) =>
		spawnSync("env", [path, cmd, ...args], { cwd: ROOT, stdio: "inherit" }).status === 0;
	if (!step("git", ["pull", "--ff-only"])) {
		console.error(`could not fast-forward ${ROOT}: commit or stash local changes there, then retry`);
		return false;
	}
	return step(join(ROOT, "setup"), ["--yes"]);
}
