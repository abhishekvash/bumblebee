/**
 * Uniform pluggable harness contract shared by every AI stage, Atlas, and Replies.
 */
import type { Context } from "@earendil-works/chord/context";
import type { z } from "zod";
import type { ReadSpan } from "../agents/tools.ts";
import type { ThinkingLevel } from "../config/constants.ts";
import type { AnyRuntime } from "../durable/util.ts";

export const HARNESS_KINDS = ["agy", "pi-claude-code", "pi-codex"] as const;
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
	/** The user's own file laid over it, when there is one. */
	readonly userPath?: string;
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
	/** Optional set of repo-relative paths findings must stay within (enforced in-tool for the `pi-*` harnesses). */
	readonly allowedPaths?: ReadonlySet<string>;
	/** Live progress count extractor for findings reported by this job. */
	readonly found?: (data: T) => number;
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

export type HarnessJobSource = "ran" | "replayed" | "carried";

export type HarnessJobHandle = {
	running(): void;
	waiting(): void;
	activity(path: string): void;
	settle(outcome: "done" | "failed" | "unavailable", meta?: { source?: HarnessJobSource; findings?: number }): void;
};

/** Narrow observer port so `HarnessRunner` reports live job progress without depending on `src/review/progress.ts`. */
export type HarnessObserver = {
	job(key: string): HarnessJobHandle;
	wait(why: string, until: number): () => void;
};

export type HarnessStatus = { ok: true } | { ok: false; what: string; fix: string };

export type HarnessModel = { readonly id: string; readonly label: string };

export interface HarnessAdapter {
	readonly kind: HarnessKind;
	readonly tracksReads: boolean;
	/** Cheap local check (installed, signed in as far as can be told offline); runs before every review. */
	checkReady(entry: HarnessEntry): Promise<HarnessStatus>;
	/** Make one tiny real model call, proving that login, plan and model all work. Uses a little quota. */
	probe?(entry: HarnessEntry, model: string): Promise<HarnessStatus>;
	/** The models this account can pick from. Rejects when the vendor can't be asked. */
	listModels?(entry: HarnessEntry): Promise<readonly HarnessModel[]>;
	run<T>(
		runtime: AnyRuntime,
		req: HarnessRequest<T>,
		resolved: ResolvedRoleHarness,
		context: Context,
	): Promise<HarnessResult<T>>;
	shutdown?(): void;
}
