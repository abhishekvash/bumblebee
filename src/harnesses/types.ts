/**
 * Uniform pluggable harness contract shared by every AI stage, Atlas, and Replies.
 */
import type { Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { z } from "zod";
import type { ReadSpan } from "../agents/tools.ts";
import type { ThinkingLevel } from "../config/constants.ts";
import type { AnyRuntime } from "../durable/util.ts";

export const HARNESS_KINDS = ["agy", "pi-claude-code"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

export const ROLE_NAMES = [
	"plan_group",
	"precision",
	"hunt",
	"design",
	"check",
	"check_deep",
	"verify",
	"recheck",
	"consolidate",
	"describe",
	"atlas",
	"reply",
] as const;
export type RoleName = (typeof ROLE_NAMES)[number];

export type HarnessFailureKind =
	| "turn_limit"
	| "timeout"
	| "rate_limit"
	| "billing"
	| "auth"
	| "transient"
	| "schema"
	| "denied_action"
	| "other";

export type HarnessEntry = {
	readonly bin?: string;
	readonly pool: string;
	readonly concurrency: number;
	readonly timeoutMin?: number;
};

export type RoleHarnessConfig = {
	readonly harness: HarnessKind;
	readonly model?: string;
	readonly effort: ThinkingLevel;
	readonly stage1?: boolean;
	readonly concurrency?: number;
};

export type HarnessesConfig = {
	readonly harnesses: Readonly<Record<HarnessKind, HarnessEntry>>;
	readonly roles: Readonly<Record<RoleName, RoleHarnessConfig>>;
	readonly digest: string;
	readonly sourcePath?: string;
};

export type ResolvedRoleHarness = {
	readonly role: RoleName;
	readonly harness: HarnessKind;
	readonly pool: string;
	readonly bin?: string;
	readonly model?: string;
	readonly effort: ThinkingLevel;
	readonly concurrency: number;
	readonly timeoutMin: number;
	/** Stable tag folded into memo & carry keys so editing harnesses.yml invalidates stale cached results. */
	readonly cacheKey: string;
};

export type HarnessRequest<T> = {
	/** Base content-hashed key; `HarnessRunner` appends the resolved harness/model/effort tag automatically. */
	readonly key: string;
	readonly role: RoleName;
	readonly instructions: string;
	readonly input: string;
	readonly worktree: string;
	readonly schema: z.ZodType<T>;
	readonly maxTurns?: number;
	readonly timeoutMs?: number;
	/** Optional set of repo-relative paths findings must stay within (enforced in-tool for pi-claude-code). */
	readonly allowedPaths?: ReadonlySet<string>;
	/** Live progress count extractor for findings reported by this job. */
	readonly found?: (data: T) => number;
	/** Optional prior session/conversation id to resume (used by 2-turn Design Review). */
	readonly resumeSessionId?: string;
	readonly onRead?: (path: string) => void;
	readonly signal?: AbortSignal;
};

export type HarnessDone<T> = {
	readonly status: "done";
	readonly data: T;
	readonly harness: HarnessKind;
	readonly model: string;
	readonly tokens: number;
	readonly reads: readonly ReadSpan[];
	readonly tracksReads: boolean;
	readonly calls: number;
	readonly sessionId?: string;
};

export type HarnessFailed = {
	readonly status: "failed" | "unavailable";
	readonly failureKind: HarnessFailureKind;
	readonly detail: string;
	readonly retryAt?: number;
};

export type HarnessResult<T> = HarnessDone<T> | HarnessFailed;

export interface HarnessAdapter {
	readonly kind: HarnessKind;
	readonly tracksReads: boolean;
	checkReady(
		entry: HarnessEntry,
		toolsDir?: string,
		models?: MutableModels,
	): Promise<{ ok: true } | { ok: false; what: string; fix: string }>;
	run<T>(
		runtime: AnyRuntime,
		req: HarnessRequest<T>,
		resolved: ResolvedRoleHarness,
		context: Context,
	): Promise<HarnessResult<T>>;
}
