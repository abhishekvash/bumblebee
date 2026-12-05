/**
 * Process-wide services that task code needs but can't carry in JSON task input: GitHub access, workspace,
 * scanner settings, pluggable harness runner & admission. Set once at boot before the Harness resumes.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { runAtlasEditor } from "./atlas/editor.ts";
import type { AtlasQueryService } from "./atlas/query.ts";
import type { AtlasStore } from "./atlas/store.ts";
import type { Config } from "./config/env.ts";
import type { Workspace } from "./git/workspace.ts";
import type { GitHubPort } from "./github/client.ts";
import type { HarnessRunner } from "./harnesses/runner.ts";
import type { DailyCallBudget } from "./index/embed.ts";
import type { Log } from "./log.ts";
import type { Admission } from "./models/admission.ts";
import type { ScannerSettings } from "./scanners/registry.ts";

export type Services = {
	readonly config: Config;
	readonly log: Log;
	readonly models: MutableModels;
	readonly harnesses: HarnessRunner;
	readonly admission: Admission;
	readonly geminiBudget?: DailyCallBudget;
	readonly workspace: Workspace;
	readonly scanners: ScannerSettings;
	readonly github: (installationId: number) => GitHubPort;
	readonly botLogin: string;
	readonly settings: {
		readonly maxReviews: number;
		readonly paused: boolean;
		readonly debounceMs: number;
		readonly atlasEnabled?: boolean;
	};
	readonly atlasStore?: AtlasStore;
	readonly atlasQuery?: AtlasQueryService;
	readonly atlasEditorRunner?: typeof runAtlasEditor;
};

let current: Services | undefined;
export function setServices(s: Services): void {
	current = s;
}
export function services(): Services {
	if (!current) throw new Error("services not initialized");
	return current;
}

/** Repository root (rules/, vendor/, harnesses.yml, node_modules/). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
