/**
 * Process-wide services that task code needs but can't carry in JSON task input: GitHub access, workspace,
 * scanner settings, model tiers. Set once at boot (server or dry-run) before the Harness resumes.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { Config } from "./config/env.ts";
import type { Workspace } from "./git/workspace.ts";
import type { GitHubPort } from "./github/client.ts";
import type { Log } from "./log.ts";
import type { Admission } from "./models/admission.ts";
import type { ScannerSettings } from "./scanners/registry.ts";

export type Services = {
	readonly config: Config;
	readonly log: Log;
	readonly models: MutableModels;
	readonly admission: Admission;
	readonly workspace: Workspace;
	readonly scanners: ScannerSettings;
	readonly github: (installationId: number) => GitHubPort;
	readonly botLogin: string;
	readonly settings: { readonly maxReviews: number; readonly paused: boolean; readonly debounceMs: number };
	/** Dry-run: capture what would be published instead of writing to GitHub. */
	readonly dryRun?: { readonly showPrompt: boolean; readonly sink: (event: string, data: unknown) => void };
};

let current: Services | undefined;
export function setServices(s: Services): void {
	current = s;
}
export function services(): Services {
	if (!current) throw new Error("services not initialized");
	return current;
}

/** Repository root (rules/, vendor/, node_modules/). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
