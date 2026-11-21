/**
 * All Bumblebee durable state: pi-durable documents in the Harness storage (no side tables).
 * Validated shapes and the M0 spike: spikes/durable-toy/FINDINGS.md.
 */
import { defineDoc, defineDocFamily, type JsonObject } from "@earendil-works/pi-durable";

export type PrKey = string; // "owner/repo#123"
export const prKey = (owner: string, repo: string, number: number): PrKey => `${owner}/${repo}#${number}`;
export function parsePrKey(key: PrKey): { owner: string; repo: string; number: number } {
	const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key);
	if (!m) throw new Error(`bad PR key ${key}`);
	return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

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
};
export type PendingAsk = {
	id: string;
	commentId: number;
	threadCommentId: number | null;
	author: string;
	body: string;
	authorCanWrite: boolean;
	isPrAuthor: boolean;
	/** Where the command was written (reactions use a different endpoint for inline review comments). */
	source?: "issue" | "review";
};

export type PrState = {
	installationId: number;
	conversationId: number | null;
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
	active: { taskId: number; generation: number } | null;
	activeReplies: number[];
	lastReviewedSha: string | null;
	/** Code paths no reviewer read in the last published review: the next incremental review reads them whole. */
	unreadPaths?: string[];
	/** The force-review label, recorded only when a writer added it; cleared when it is removed. */
	forceLabel?: { by: string; at: number } | null;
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
		forceLabel: null,
		updatedAt: 0,
	}),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 20,
});

export type FindingStatus = "open" | "fixed" | "unknown" | "waived" | "suppressed";
export type LedgerEntry = {
	fp: string;
	origin: string;
	rule: string;
	path: string;
	startLine: number;
	endLine: number;
	side: "LEFT" | "RIGHT";
	severity: string;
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

/** Delivery ids already routed. Pruned by the reconciler after `INBOX_TTL_MS`. */
export type Inbox = { seen: Record<string, number> };
export const INBOX_TTL_MS = 7 * 24 * 3600_000;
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
	priorityBurst?: number;
};
export const SlotsDoc = defineDoc<Slots>({
	kind: "bb.slots",
	version: 1,
	scope: "session",
	initial: () => ({ held: {}, waiting: [] }),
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

export type RepoState = {
	installationId: number;
	defaultBranch: string;
	indexSha: string | null;
	pendingMerges: { pr: number; mergeSha: string; at: number }[];
	atlasTaskId: number | null;
	indexTaskId: number | null;
	pendingIndexSha: string | null;
};
export const RepoStateDoc = defineDocFamily<RepoState, { installationId: number }>({
	kind: "bb.repoState",
	version: 1,
	scope: "session",
	family: true,
	initial: (seed) => ({
		installationId: seed.installationId,
		defaultBranch: "main",
		indexSha: null,
		pendingMerges: [],
		atlasTaskId: null,
		indexTaskId: null,
		pendingIndexSha: null,
	}),
	checkpointWhen: () => true,
});

/** Session-wide registry of known PRs and repos (docs can't be scanned by family). */
export type Catalog = { prs: Record<PrKey, { open: boolean; updatedAt: number }>; repos: Record<string, number> };
export const CatalogDoc = defineDoc<Catalog>({
	kind: "bb.catalog",
	version: 1,
	scope: "session",
	initial: () => ({ prs: {}, repos: {} }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 50,
});
