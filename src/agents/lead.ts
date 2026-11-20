/**
 * The lead conversation: whole-PR understanding across pushes, as a REBUILDABLE PROJECTION of the ledger.
 *
 * Each review run submits one turn: the authoritative ledger slice (open findings + statuses), the delta, and the
 * batch reviewers' findings. The lead looks for CROSS-FILE issues the per-batch reviewers can't see (a caller not
 * updated, a contract changed in one file and relied on in another) and reports them with report_findings.
 *
 * Rebuild rules (reset(handoff) from the ledger + PR digest): force-push/rebase, base change, provider switch,
 * token budget exceeded, last turn older than the cache window, epoch change. Nothing important lives only in the
 * transcript, so a reset loses no state.
 *
 * Owned by the per-PR system conversation (not the review task), so it survives across reviews; the review task
 * holds it only for its turn and aborts the turn on supersede.
 */
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, configure, type Tx, UsageDoc } from "@earendil-works/pi-durable";
import type { LedgerEntry } from "../durable/docs.ts";
import { commitValue } from "../durable/util.ts";
import type { ModelRef } from "../models/index.ts";
import { services } from "../runtime.ts";
import { DOCTRINE, untrusted } from "./prompts.ts";
import { bindReviewer, type ReportedFinding, ReviewerTools, unbindReviewer } from "./tools.ts";

export const LEAD_CACHE_WINDOW_MS = 10 * 60_000;
export const LEAD_TOKEN_BUDGET = 400_000;

export type LeadMeta = {
	conversationId: number;
	model: ModelRef;
	lastTurnAt: number;
	tokens: number;
	headSha: string;
	baseSha: string;
	epoch: number;
};

export const LEAD_INSTRUCTIONS = `${DOCTRINE}

## Your role: lead reviewer for the whole pull request
Batch reviewers have already reviewed groups of files independently; their findings are given to you.
Your job is what they cannot see: issues that span files. Look for callers not updated after a signature,
contract, or behaviour change; inconsistent assumptions between files; missing migrations/config for new code;
and changes that break something elsewhere in the repository. Use grep/read_file to check call sites.
Do NOT repeat batch findings or already-known findings. Report only new cross-file issues (often none).`;

/** Why the lead must be rebuilt, or undefined to continue it. */
export function rebuildReason(
	meta: LeadMeta | undefined,
	now: number,
	cur: { headAncestor: boolean; baseSha: string; epoch: number; model: ModelRef },
): string | undefined {
	if (!meta) return "new";
	if (meta.epoch !== cur.epoch) return "epoch";
	if (!cur.headAncestor) return "force-push";
	if (meta.baseSha !== cur.baseSha) return "base-changed";
	if (meta.model.provider !== cur.model.provider || meta.model.modelId !== cur.model.modelId) return "provider-switch";
	if (meta.tokens > LEAD_TOKEN_BUDGET) return "token-budget";
	if (now - meta.lastTurnAt > LEAD_CACHE_WINDOW_MS) return "cold";
	return undefined;
}

export function handoff(ledger: Readonly<Record<string, LedgerEntry>>, digest: string): string {
	const open = Object.values(ledger)
		.filter((e) => e.status === "open" || e.status === "suppressed" || e.status === "waived")
		.map((e) => `- [${e.status}] ${e.path}:${e.startLine} ${e.title}`);
	return `Context so far (authoritative ledger):\n${open.join("\n") || "(no findings yet)"}\n\n${digest}`;
}

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
type RT = any;

/**
 * Run one lead turn. `ownerConversationId` is the per-PR system conversation; the lead is a child of it so it
 * outlives the review task. Returns new cross-file findings and the updated meta.
 */
export async function leadTurn(
	runtime: RT,
	a: {
		meta: LeadMeta | undefined;
		model: ModelRef;
		worktree: string;
		allowedPaths: ReadonlySet<string>;
		headAncestor: boolean;
		headSha: string;
		baseSha: string;
		epoch: number;
		ledger: Readonly<Record<string, LedgerEntry>>;
		batchFindings: readonly ReportedFinding[];
		diffSummary: string;
		title: string;
		body: string;
	},
	context: Context,
): Promise<
	| { findings: ReportedFinding[]; meta: LeadMeta; rebuilt: string | undefined; tokens: number; usd: number }
	| { error: string }
> {
	const s = services();
	const now = Date.now();
	const why = rebuildReason(a.meta, now, {
		headAncestor: a.headAncestor,
		baseSha: a.baseSha,
		epoch: a.epoch,
		model: a.model,
	});
	let conversationId = a.meta?.conversationId;
	if (why === "new" || conversationId === undefined) {
		conversationId = await commitValue(
			runtime,
			async (tx: Tx) => {
				const c = await tx.createConversation({ ownership: { kind: "ownerless" } });
				await configure(tx, c.id, {
					model: a.model,
					thinkingLevel: "medium",
					extensions: [ReviewerTools],
					instructions: LEAD_INSTRUCTIONS,
					cwd: a.worktree,
					maxTurns: 30,
				});
				return c.id as number;
			},
			context,
		);
	} else if (why) {
		const conv = await runtime.conversation(conversationId as ConversationId, context);
		await commitValue(
			runtime,
			async (tx: Tx) => {
				await configure(tx, conversationId as ConversationId, { model: a.model, cwd: a.worktree });
				return null;
			},
			context,
		);
		await conv?.reset?.(handoff(a.ledger, `PR: ${a.title}`), context).catch(() => undefined);
	} else {
		await commitValue(
			runtime,
			async (tx: Tx) => {
				await configure(tx, conversationId as ConversationId, { cwd: a.worktree });
				return null;
			},
			context,
		);
	}
	const binding = bindReviewer(conversationId, a.worktree, a.allowedPaths);
	try {
		const before = await usageOf(runtime, conversationId, context);
		const result = await s.admission.with(
			a.model.provider,
			async () => {
				const conv = await runtime.conversation(conversationId as ConversationId, context);
				if (!conv) throw new Error("lead conversation missing");
				const sub = await conv.submit(
					{
						type: "input",
						requestId: `lead:${a.headSha}:${runtime.taskId}`,
						content: [
							`Review turn for head \`${a.headSha.slice(0, 7)}\`.`,
							a.batchFindings.length
								? `Batch reviewers reported:\n${a.batchFindings.map((f) => `- ${f.path}:${f.startLine} ${f.title}`).join("\n")}`
								: "Batch reviewers reported nothing.",
							untrusted("pr.title", a.title),
							untrusted("pr.body", a.body.slice(0, 4000)),
							untrusted("changes", a.diffSummary),
						].join("\n\n"),
					},
					context,
				);
				return sub.wait(context);
			},
			runtime.signal,
		);
		const after = await usageOf(runtime, conversationId, context);
		const tokens = after.tokens - before.tokens;
		const usd = after.usd - before.usd;
		if (result.status !== "done" || !binding.reported)
			return { error: `lead ended without report_findings (${result.status})` };
		return {
			findings: binding.findings,
			meta: {
				conversationId,
				model: a.model,
				lastTurnAt: Date.now(),
				tokens: after.tokens,
				headSha: a.headSha,
				baseSha: a.baseSha,
				epoch: a.epoch,
			},
			rebuilt: why,
			tokens,
			usd,
		};
	} finally {
		unbindReviewer(conversationId);
	}
}

async function usageOf(
	runtime: RT,
	conversationId: number,
	context: Context,
): Promise<{ tokens: number; usd: number }> {
	const u = await runtime.snapshot(UsageDoc, conversationId as ConversationId, context);
	const models = Object.values((u?.models ?? {}) as Record<string, { totalTokens: number; cost: { total: number } }>);
	return { tokens: models.reduce((s, m) => s + m.totalTokens, 0), usd: models.reduce((s, m) => s + m.cost.total, 0) };
}
