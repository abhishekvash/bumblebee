/**
 * All Bumblebee durable state: pi-durable documents in the Harness storage (no side tables).
 */
import {
	type ConversationId,
	defineDoc,
	defineDocFamily,
	type JsonObject,
	type TaskId,
} from "@earendil-works/pi-durable";
import { SERVER_DEFAULTS } from "../config/constants.ts";
import type { FindingImpact, Severity } from "../core/finding.ts";
import type { PrKey } from "../core/pr-key.ts";
import type { Command } from "../github/events.ts";

export type { PrKey };

export type ReviewReason =
	| "opened"
	| "push"
	| "ready"
	| "reopened"
	| "base_changed"
	| "command"
	| "rerequested"
	| "reconcile";

export type PendingReview = {
	generation: number;
	reason: ReviewReason;
	priority: boolean;
	full: boolean;
	aiEnabled: boolean;
	/** `@bumblebee review --force` by this writer: review in full even above the size ceiling (this head only). */
	force?: string;
	/** Re-run of gate + summary/description only (after a waiver or suppression), skipping AI review. */
	gateOnly?: true;
	/** Times this review already stopped for an unavailable model and was queued again (src/durable/unavailable.ts). */
	retry?: number;
};

export type PendingAsk =
	| {
			kind: "thread_reply";
			id: string;
			commentId: number;
			threadCommentId: number;
			author: string;
			body: string;
	  }
	| {
			kind: "command";
			id: string;
			commentId: number;
			source: "issue" | "review";
			author: string;
			command: Command;
	  };

export type PrState = {
	installationId: number;
	conversationId: ConversationId | null;
	epoch: number;
	generation: number;
	headSha: string;
	baseSha: string;
	baseRef: string;
	author: string;
	authorIsBot: boolean;
	draft: boolean;
	closed: boolean;
	merged: boolean;
	title: string;
	body: string;
	pending: PendingReview | null;
	asks: PendingAsk[];
	active: { taskId: TaskId; generation: number } | null;
	activeReplies: TaskId[];
	lastReviewedSha: string | null;
	/** Code paths no reviewer read in the last published review: the next incremental review reads them whole. */
	unreadPaths: string[];
	/** The force-review label, recorded only when a writer added it; cleared when it is removed. */
	forceLabel: { by: string; at: number } | null;
	/** AI coverage record for the last reviewed head, preserved so gate-only waiver/suppression re-runs keep it. */
	aiCoverage?: { sha: string; full: boolean; reasons: string[] } | null;
	/**
	 * The re-review a rate-limited review scheduled (`bb.review.requeue` fires only while its token is here). Any
	 * review that reads code clears it when it starts: that review replaces the scheduled one.
	 */
	requeue?: { token: string } | null;
	updatedAt: number;
};

export const PrStateDoc = defineDocFamily<PrState, { installationId: number }>({
	kind: "bb.prState",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => ({
		installationId: seed.installationId,
		conversationId: null,
		epoch: 1,
		generation: 0,
		headSha: "",
		baseSha: "",
		baseRef: "",
		author: "",
		authorIsBot: false,
		draft: false,
		closed: false,
		merged: false,
		title: "",
		body: "",
		pending: null,
		asks: [],
		active: null,
		activeReplies: [],
		lastReviewedSha: null,
		unreadPaths: [],
		forceLabel: null,
		aiCoverage: null,
		requeue: null,
		updatedAt: 0,
	}),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 20,
});

export type FindingStatus = "open" | "fixed" | "unknown" | "waived" | "suppressed";
export type FindingDisposition = "fix" | "worth" | "minor" | "refuted" | "merged" | "preexisting" | "design";
export type LedgerEntry = {
	fp: string;
	origin: string;
	rule: string;
	path: string;
	startLine: number;
	endLine: number;
	side: "LEFT" | "RIGHT";
	severity: Severity;
	title: string;
	deterministic: boolean;
	blocking: boolean;
	status: FindingStatus;
	firstSeenSha: string;
	lastSeenSha: string;
	commentId: number | null;
	threadId: string | null;
	inSummary: boolean;
	waiver: { by: string; reason: string; at: number } | null;
	suppressedBy: string | null;
	verify?: "confirmed" | "unverified";
	impact?: FindingImpact;
	disposition?: FindingDisposition;
	/** Short claim excerpt (<=600 chars) for open-finding recheck on later pushes. */
	claim?: string;
	resolvedBy?: string | null;
	recheck?: { sha: string; status: "confirmed" | "fixed" | "unverified"; note?: string };
};
export type Ledger = { entries: Record<string, LedgerEntry> };

export const LedgerDoc = defineDocFamily<Ledger, null>({
	kind: "bb.ledger",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ entries: {} }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 20,
});

/**
 * What a review that stopped for an unavailable model leaves for the review queued to replace it (src/durable/carry.ts):
 * whole finished stages (focused checks, design review, the hunter), finished subagent runs (by their content-hashed
 * key: a hunter unit, a verifier chunk…) and OCR's result. Reused only by that re-review, and only for the same
 * generation, head, delta, config commit and review scope.
 */
export type StageCarry = {
	generation: number;
	headSha: string;
	deltaFrom: string;
	configSha: string;
	/** The review's scope (AI on, forced, plan digest): outputs from another scope don't apply. */
	scope: string;
	/** Digest of the ReviewPlan so carried unit results never mismatch a regrouped plan. */
	planDigest?: string;
	/** Stage name → its stored output (JSON). */
	stages: Record<string, string>;
	/** Subagent key → its finished result. */
	subagents: Record<string, JsonObject>;
	/** Legacy unused field retained for schema compatibility with existing SQLite snapshots. */
	ocr?: JsonObject | null;
};
export const StageCarryDoc = defineDocFamily<StageCarry, null>({
	kind: "bb.stageCarry",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({
		generation: -1,
		headSha: "",
		deltaFrom: "",
		configSha: "",
		scope: "",
		planDigest: "",
		stages: {},
		subagents: {},
		ocr: null,
	}),
	checkpointWhen: () => true,
});

/** A task's finished subagent runs (key → result), so a review that has to stop can hand them on. */
export const SubagentDoneDoc = defineDocFamily<{ results: Record<string, JsonObject> }, null>({
	kind: "bb.subagentDone",
	version: 1,
	scope: "task",
	family: true,
	initial: () => ({ results: {} }),
	checkpointWhen: () => true,
});

/** Delivery ids already routed. Pruned by the reconciler after `INBOX_TTL_MS`. */
export type Inbox = { seen: Record<string, number> };
export const INBOX_TTL_MS = SERVER_DEFAULTS.inboxTtlMs;
export const InboxDoc = defineDoc<Inbox>({
	kind: "bb.inbox",
	version: 1,
	scope: "session",
	initial: () => ({ seen: {} }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});

export type Slots = {
	held: Record<string, PrKey>; // taskId → pr
	waiting: { pr: PrKey; priority: boolean; since: number }[];
	/** Priority reviews started in a row since the last normal one (fairness across kicks). */
	priorityBurst: number;
};
export const SlotsDoc = defineDoc<Slots>({
	kind: "bb.slots",
	version: 1,
	scope: "session",
	initial: () => ({ held: {}, waiting: [], priorityBurst: 0 }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});

export type IntentState = "pending" | "done";
export type Intent = { state: IntentState; result: JsonObject | null; at: number };
/** One per review run (`<prKey>:<generation>`). */
export type Outbox = { intents: Record<string, Intent> };
export const OutboxDoc = defineDocFamily<Outbox, null>({
	kind: "bb.outbox",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ intents: {} }),
	checkpointWhen: () => true,
});

/** Session-wide registry of known PRs (docs can't be scanned by family). */
export type Catalog = { prs: Record<PrKey, { open: boolean; updatedAt: number }> };
export const CatalogDoc = defineDoc<Catalog>({
	kind: "bb.catalog",
	version: 1,
	scope: "session",
	initial: () => ({ prs: {} }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});

export type StoredHumanReview = { path: string; startLine?: number; endLine?: number; why: string };
export type StoredOverview = {
	sha: string;
	baseSha: string;
	mergeBase: string;
	totalLines: number;
	tldr: string;
	changeType: "engineering" | "product" | "mixed";
	userFlow?: { before: string; after: string; detail?: string };
	mermaid?: string;
	humanReview: StoredHumanReview[];
};
export type OverviewState = {
	overview: StoredOverview | null;
	/** Per-path hunter summaries merged across incremental runs so structural full refreshes keep whole-branch context. */
	unitSummariesByPath: Record<string, string>;
	/** Per-path hunter topics (a few words), merged the same way: the code-owner lines of the PR description. */
	topicsByPath?: Record<string, string>;
};
export const OverviewDoc = defineDocFamily<OverviewState, null>({
	kind: "bb.overview",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ overview: null, unitSummariesByPath: {} }),
	checkpointWhen: () => true,
});

export type PendingAtlasPr = {
	pr: number;
	title: string;
	body: string;
	author: string;
	authorIsBot: boolean;
	headSha: string;
	baseSha: string;
	mergeSha?: string;
	mergedAt: string;
};

export type AtlasRepoState = {
	installationId: number;
	cloneUrl: string;
	defaultBranch: string;
	lastProcessedSha: string | null;
	dirty: boolean;
	forceRefresh: boolean;
	optedOut: boolean;
	pendingPrs: PendingAtlasPr[];
	activeTaskId: TaskId | null;
	lastManualRefreshAt: number;
	updatedAt: number;
};

export const AtlasRepoDoc = defineDocFamily<AtlasRepoState, { installationId?: number }>({
	kind: "bb.atlasRepo",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => ({
		installationId: seed.installationId ?? 0,
		cloneUrl: "",
		defaultBranch: "",
		lastProcessedSha: null,
		dirty: false,
		forceRefresh: false,
		optedOut: false,
		pendingPrs: [],
		activeTaskId: null,
		lastManualRefreshAt: 0,
		updatedAt: 0,
	}),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 20,
});

export type AtlasRegistry = { repos: Record<string, { updatedAt: number }> };
export const AtlasRegistryDoc = defineDoc<AtlasRegistry>({
	kind: "bb.atlasRegistry",
	version: 1,
	scope: "session",
	initial: () => ({ repos: {} }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});
