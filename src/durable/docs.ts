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
import type { Severity } from "../core/finding.ts";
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
