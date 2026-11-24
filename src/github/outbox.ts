/**
 * Idempotent GitHub writes. Each write is an *intent* in bb.outbox (keyed per review run), executed, then marked
 * done in its own commit. After a crash, a pending intent is RECONCILED against GitHub by hidden markers before
 * retrying, so nothing is posted twice.
 *
 * The outbox is driven from inside a task phase; `commit` is the task runtime's commit.
 */
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { errorMessage, httpStatus, isRecord } from "../core/errors.ts";
import { must } from "../core/must.ts";
import { redactSecrets } from "../core/redact.ts";
import { type Outbox, OutboxDoc } from "../durable/docs.ts";
import {
	descriptionHasRun,
	descriptionSemanticallyEqual,
	parseFps,
	runMarker,
	spliceDescriptionBlock,
	stripDescriptionBlock,
	SUMMARY_MARKER,
} from "../review/markers.ts";
import type { CheckConclusion, GitHubPort, PullInfo, ReviewComment } from "./client.ts";

type Commit = <T>(change: (tx: Tx) => T | Promise<T>, context: Context) => Promise<T>;
type Snapshot = (key: string) => Promise<Readonly<Outbox> | undefined>;

/** Outbox doc key of one run. Shared with cleanup paths that must find this run's intents. */
export const outboxKey = (runKey: string, runId: string) => `${runKey}@${runId}`;
/** Check Run external_id of one run. Shared with cleanup paths that must find this run's check. */
export const checkExternalId = (runKey: string, runId: string) => `${runKey}:${runId}`;

export class Publisher {
	readonly #gh: GitHubPort;
	readonly #owner: string;
	readonly #repo: string;
	readonly #number: number;
	readonly #runKey: string;
	readonly #runId: string;
	readonly #commit: Commit;
	readonly #snapshot: Snapshot;
	readonly #ctx: Context;
	readonly #botLogin: string;

	constructor(a: {
		gh: GitHubPort;
		owner: string;
		repo: string;
		number: number;
		runKey: string;
		runId: string;
		commit: Commit;
		snapshot: Snapshot;
		context: Context;
		botLogin: string;
	}) {
		this.#gh = a.gh;
		this.#owner = a.owner;
		this.#repo = a.repo;
		this.#number = a.number;
		// task-unique: a rerun of the same generation (command, rerequest, waiver) must not reuse done intents
		this.#runKey = outboxKey(a.runKey, a.runId);
		this.#runId = a.runId;
		this.#commit = a.commit;
		this.#snapshot = a.snapshot;
		this.#ctx = a.context;
		this.#botLogin = a.botLogin;
	}

	async #intent<T extends JsonObject>(
		name: string,
		reconcile: () => Promise<T | undefined>,
		execute: () => Promise<T>,
	): Promise<T> {
		const ob = await this.#snapshot(this.#runKey);
		const existing = ob?.intents[name];
		if (existing?.state === "done") return existing.result as T;
		if (existing?.state === "pending") {
			const found = await reconcile();
			if (found) {
				await this.#mark(name, found);
				return found;
			}
		} else {
			await this.#commit(async (tx) => {
				(await tx.doc(OutboxDoc, this.#runKey, null)).intents[name] = {
					state: "pending",
					result: null,
					at: Date.now(),
				};
			}, this.#ctx);
		}
		this.#fence();
		const result = await execute();
		await this.#mark(name, result);
		return result;
	}

	/** Supersession fence: called right before each GitHub mutation, so an aborted run stops writing. */
	#fence(): void {
		this.#ctx.abortSignal?.throwIfAborted();
	}

	#mark(name: string, result: JsonObject): Promise<void> {
		return this.#commit(async (tx) => {
			(await tx.doc(OutboxDoc, this.#runKey, null)).intents[name] = { state: "done", result, at: Date.now() };
		}, this.#ctx);
	}

	/** Check Run: created once per run (external_id, made run-unique with the run id), updated in place. */
	async ensureCheck(headSha: string, externalId: string, title: string, summary: string): Promise<number> {
		externalId = checkExternalId(externalId, this.#runId);
		summary = redactSecrets(summary);
		title = redactSecrets(title);
		const r = await this.#intent<{ id: number }>(
			"check.create",
			async () => {
				const found = await this.#gh.findCheckRun(this.#owner, this.#repo, headSha, externalId, "Bumblebee");
				return found ? { id: found.id } : undefined;
			},
			async () => ({
				id: (
					await this.#gh.createCheckRun(this.#owner, this.#repo, {
						headSha,
						externalId,
						name: "Bumblebee",
						status: "in_progress",
						title,
						summary,
					})
				).id,
			}),
		);
		return r.id;
	}

	async completeCheck(
		id: number,
		conclusion: CheckConclusion,
		title: string,
		summary: string,
		text: string,
	): Promise<void> {
		// scanner diagnostics and model text can repeat a secret; Check Run output is visible to anyone with read access
		title = redactSecrets(title);
		summary = redactSecrets(summary);
		text = redactSecrets(text);
		await this.#intent(
			"check.complete",
			async () => undefined,
			async () => {
				await this.#gh.updateCheckRun(this.#owner, this.#repo, id, {
					status: "completed",
					conclusion,
					title,
					summary,
					text,
				});
				return { conclusion };
			},
		);
	}

	/** Sticky summary: find ours by marker AND author, edit in place; create once. */
	async upsertSummary(body: string, phase: string): Promise<number> {
		body = redactSecrets(body);
		const find = async () => {
			const all = await this.#gh.listIssueComments(this.#owner, this.#repo, this.#number);
			return all.find((c) => c.body.includes(SUMMARY_MARKER) && c.user === this.#botLogin);
		};
		const r = await this.#intent<{ id: number }>(
			`summary.${phase}`,
			async () => {
				const c = await find();
				return c?.body.includes(runMarker(this.#runId)) && c.body === body ? { id: c.id } : undefined;
			},
			async () => {
				const c = await find();
				this.#fence(); // the listing above may have outlived a supersede
				if (c) {
					await this.#gh.updateIssueComment(this.#owner, this.#repo, c.id, body);
					return { id: c.id };
				}
				return { id: (await this.#gh.createIssueComment(this.#owner, this.#repo, this.#number, body)).id };
			},
		);
		return r.id;
	}

	/**
	 * Bounded PR-description block (`<!-- bb:description:start -->` … `<!-- bb:description:end -->`).
	 * Re-reads live PR body immediately before `PATCH`, checks head SHA, preserves author text verbatim, skips
	 * semantic no-ops (avoiding `pull_request: [edited]` workflow churn), and shrinks progressively under GitHub's 65k cap.
	 * Passing an empty `block` strips an existing block when a repo disables `description.enabled`.
	 */
	async upsertDescription(
		block: string,
		phase: string,
		opts: { expectedHeadSha: string; shrink?: (maxChars: number) => string | null },
	): Promise<{ updated: boolean; reason: string }> {
		const cleanedBlock = block.trim() === "" ? "" : redactSecrets(block);
		return this.#intent<{ updated: boolean; reason: string }>(
			`description.${phase}`,
			async () => {
				const live = await this.#gh.pull(this.#owner, this.#repo, this.#number);
				if (cleanedBlock === "") {
					return stripDescriptionBlock(live.body) !== live.body
						? undefined
						: { updated: false, reason: "already_absent" };
				}
				return descriptionHasRun(live.body, this.#runId) ? { updated: true, reason: "reconciled" } : undefined;
			},
			async () => {
				if (!this.#gh.updatePullBody) return { updated: false, reason: "unsupported" };
				const live = await this.#gh.pull(this.#owner, this.#repo, this.#number);
				if (live.headSha !== opts.expectedHeadSha) return { updated: false, reason: "head_moved" };
				if (cleanedBlock === "") {
					const stripped = stripDescriptionBlock(live.body);
					if (stripped === live.body) return { updated: false, reason: "already_absent" };
					this.#fence();
					await this.#gh.updatePullBody(this.#owner, this.#repo, this.#number, stripped);
					return { updated: true, reason: "stripped" };
				}
				if (descriptionSemanticallyEqual(live.body, cleanedBlock)) return { updated: false, reason: "unchanged" };

				const authorLen = stripDescriptionBlock(live.body).length;
				const maxBlock = 65_000 - authorLen - 16;
				let chosen = cleanedBlock;
				if (chosen.length > maxBlock) {
					const shrunk = opts.shrink?.(maxBlock);
					if (!shrunk) return { updated: false, reason: "body_size_limit" };
					chosen = redactSecrets(shrunk);
					if (chosen.length > maxBlock) return { updated: false, reason: "body_size_limit" };
					if (descriptionSemanticallyEqual(live.body, chosen)) return { updated: false, reason: "unchanged" };
				}

				const next = spliceDescriptionBlock(live.body, chosen);
				if (next === live.body) return { updated: false, reason: "unchanged" };
				this.#fence();
				await this.#gh.updatePullBody(this.#owner, this.#repo, this.#number, next);
				return { updated: true, reason: "updated" };
			},
		);
	}

	/**
	 * Make Bumblebee's own approval match `approve`: approve `headSha` once (no-op when this head is already approved),
	 * or dismiss every standing Bumblebee approval (`onlyStale`: only those on another commit). Check-then-act, and
	 * an approval this run already posted (found by its run marker, in any state) is never posted again after a crash,
	 * so a maintainer's dismissal of it sticks.
	 */
	async syncApproval(
		approve: boolean,
		headSha: string,
		body: string,
		opts: { expectedBaseRef?: string; onlyStale?: boolean } = {},
	): Promise<{
		action: "approved" | "already_approved" | "head_moved" | "dismissed" | "none" | "unsupported";
		dismissed: number;
	}> {
		body = redactSecrets(body).slice(0, 1000);
		const marker = runMarker(this.#runId);
		const kind = approve ? "approve" : opts.onlyStale ? "stale" : "withdraw";
		return this.#intent(
			`approval.${kind}.${headSha}`,
			async () => {
				if (!approve) return undefined; // withdrawal re-runs: it is check-then-act
				const ours = (await this.#gh.listReviews(this.#owner, this.#repo, this.#number)).some(
					(r) => isBot(r.user, this.#botLogin) && r.body.includes(marker),
				);
				return ours ? { action: "approved" as const, dismissed: 0 } : undefined;
			},
			async () => {
				if (!approve) {
					const dismissed = await withdrawApprovals(this.#gh, this.#owner, this.#repo, this.#number, {
						botLogin: this.#botLogin,
						message: body,
						fence: () => this.#fence(),
						...(opts.onlyStale ? { keepCommit: headSha } : {}),
					});
					return dismissed === null
						? { action: "unsupported" as const, dismissed: 0 }
						: { action: dismissed > 0 ? ("dismissed" as const) : ("none" as const), dismissed };
				}
				const mine = (await this.#gh.listReviews(this.#owner, this.#repo, this.#number)).filter(
					(r) => isBot(r.user, this.#botLogin) && r.state === "APPROVED",
				);
				if (mine.some((r) => r.commitId === headSha)) return { action: "already_approved" as const, dismissed: 0 };
				if (!this.#gh.approvePull) return { action: "unsupported" as const, dismissed: 0 };
				// a push (or retarget) since the decision: approving the old commit would still count under branch protection
				const moved = (live: PullInfo) =>
					live.headSha !== headSha ||
					live.state !== "open" ||
					live.draft ||
					live.fork !== false ||
					(opts.expectedBaseRef !== undefined && live.baseRef !== opts.expectedBaseRef);
				if (moved(await this.#gh.pull(this.#owner, this.#repo, this.#number)))
					return { action: "head_moved" as const, dismissed: 0 };
				this.#fence();
				const { id } = await this.#gh.approvePull(this.#owner, this.#repo, this.#number, {
					commitId: headSha,
					body: `${body}\n${marker}`,
				});
				// GitHub accepts an approval of a commit that is no longer the head, and a push that raced the call won't
				// dismiss it (it predates the approval): undo it
				if (moved(await this.#gh.pull(this.#owner, this.#repo, this.#number)) && this.#gh.dismissReview) {
					await this.#gh.dismissReview(
						this.#owner,
						this.#repo,
						this.#number,
						id,
						"Bumblebee withdrew this approval: the PR changed while it was being submitted.",
					);
					return { action: "head_moved" as const, dismissed: 1 };
				}
				return { action: "approved" as const, dismissed: 0 };
			},
		);
	}

	/**
	 * Post inline comments in chunks of ≤50 per review. A 422 (unresolvable anchor) rejects a whole review, so the
	 * chunk is bisected: good comments post, bad ones are returned for the summary. Reconciles by fp marker.
	 */
	async postComments(
		headSha: string,
		comments: { fps: string[]; comment: ReviewComment }[],
		reviewBody: string,
	): Promise<{ posted: Map<string, number>; rejected: string[][] }> {
		const posted = new Map<string, number>();
		const rejected: string[][] = [];
		const CHUNK = 50;
		comments = comments.map((c) => ({ fps: c.fps, comment: { ...c.comment, body: redactSecrets(c.comment.body) } }));
		reviewBody = redactSecrets(reviewBody);
		const marker = runMarker(this.#runId);
		// only root comments posted by THIS run count: an old comment for a fixed-then-returned finding must not
		const existing = async () => {
			const all = await this.#gh.listReviewComments(this.#owner, this.#repo, this.#number);
			const m = new Map<string, number>();
			for (const c of all)
				if (c.user === this.#botLogin && c.inReplyTo === null && c.body.includes(marker))
					for (const fp of parseFps(c.body)) m.set(fp, c.id);
			return m;
		};
		const firstFp = (c: { fps: string[] }) => must(c.fps[0], "review comment missing fingerprint");
		for (let i = 0; i < comments.length; i += CHUNK) {
			const chunk = comments.slice(i, i + CHUNK);
			// keyed by the chunk's fingerprints, not its position: a regrouped replay is a different intent
			const fpKey = createHash("sha256")
				.update(chunk.map((c) => c.fps.join(",")).join(";"))
				.digest("hex")
				.slice(0, 16);
			const name = `review.chunk.${fpKey}`;
			const result = await this.#intent<{ ids: number[]; rejected: string[][] }>(
				name,
				async () => {
					const have = await existing();
					return chunk.every((c) => c.fps.every((fp) => have.has(fp)))
						? { ids: chunk.map((c) => must(have.get(firstFp(c)), "expected reconciled comment id")), rejected: [] }
						: undefined;
				},
				async () => {
					const have = await existing(); // partial crash: skip anything already there
					const todo = chunk.filter((c) => !c.fps.every((fp) => have.has(fp)));
					const bad: string[][] = [];
					const post = async (list: typeof todo): Promise<void> => {
						if (list.length === 0) return;
						this.#fence();
						try {
							await this.#gh.createReview(this.#owner, this.#repo, this.#number, {
								commitId: headSha,
								body: `${reviewBody}\n${runMarker(this.#runId)}`,
								comments: list.map((c) => c.comment),
							});
						} catch (e: unknown) {
							// bisect only anchor errors; request-wide 422s (validation, spam) propagate
							if (httpStatus(e) !== 422 || !isAnchorError(e)) throw e;
							if (list.length === 1) {
								bad.push(must(list[0], "expected single comment").fps);
								return;
							}
							const mid = Math.floor(list.length / 2);
							await post(list.slice(0, mid));
							await post(list.slice(mid));
						}
					};
					await post(todo);
					const badSet = new Set(bad.map((b) => b.join(",")));
					const missing = (m: Map<string, number>) =>
						chunk.filter((c) => !badSet.has(c.fps.join(",")) && !m.has(firstFp(c)));
					let after = new Map<string, number>();
					// pace mutations (secondary rate limits), then wait for created comments to become listable
					for (let attempt = 0; attempt < 3; attempt++) {
						await new Promise((r) => setTimeout(r, 1000));
						after = await existing();
						if (missing(after).length === 0) break;
					}
					// still not visible: fall back to the summary rather than losing the finding
					for (const c of missing(after)) bad.push(c.fps);
					return { ids: chunk.map((c) => after.get(firstFp(c)) ?? 0), rejected: bad };
				},
			);
			const ids = result.ids;
			chunk.forEach((c, j) => {
				const id = ids[j];
				if (id) for (const fp of c.fps) posted.set(fp, id);
			});
			rejected.push(...result.rejected);
		}
		return { posted, rejected };
	}

	/**
	 * Reply "✅ Fixed" and resolve the thread; idempotent per thread. The reply and the resolve are separate intents,
	 * and a pending reply is reconciled by its parent + run marker, so a crash between them never posts twice.
	 */
	async resolveFixed(fp: string, commentId: number, threadId: string, headSha: string): Promise<void> {
		void fp;
		const marker = runMarker(this.#runId);
		await this.#intent(
			`resolve.reply.${threadId}`,
			async () => {
				const all = await this.#gh.listReviewComments(this.#owner, this.#repo, this.#number);
				const c = all.find(
					(x) =>
						x.inReplyTo === commentId &&
						x.user === this.#botLogin &&
						x.body.includes(marker) &&
						x.body.startsWith("✅ Fixed"),
				);
				return c ? { id: c.id } : undefined;
			},
			async () => ({
				id: (
					await this.#gh.replyToComment(
						this.#owner,
						this.#repo,
						this.#number,
						commentId,
						`✅ Fixed in \`${headSha.slice(0, 7)}\`.\n${marker}`,
					)
				).id,
			}),
		);
		await this.#intent(
			`resolve.thread.${threadId}`,
			async () => undefined, // resolving is idempotent on GitHub
			async () => {
				return { ok: await this.#gh.resolveThread(threadId) };
			},
		);
	}

	/**
	 * Post a non-resolving "looks fixed" note when a high/critical AI finding is marked fixed by recheck alone
	 * without stage-1 re-read agreement, leaving the thread open for human confirmation.
	 */
	async noteFixed(fp: string, commentId: number, threadId: string, headSha: string): Promise<void> {
		void fp;
		const marker = runMarker(this.#runId);
		await this.#intent(
			`fixed.note.${threadId}`,
			async () => {
				const all = await this.#gh.listReviewComments(this.#owner, this.#repo, this.#number);
				const c = all.find(
					(x) =>
						x.inReplyTo === commentId &&
						x.user === this.#botLogin &&
						x.body.includes(marker) &&
						x.body.startsWith("✅ Looks fixed"),
				);
				return c ? { id: c.id } : undefined;
			},
			async () => ({
				id: (
					await this.#gh.replyToComment(
						this.#owner,
						this.#repo,
						this.#number,
						commentId,
						`✅ Looks fixed in \`${headSha.slice(0, 7)}\` (leaving thread open pending full confirmation).\n${marker}`,
					)
				).id,
			}),
		);
	}
}

/** A 422 caused by an inline anchor (line/path/hunk outside the diff), as opposed to a request-wide rejection. */
function isAnchorError(e: unknown): boolean {
	const response = isRecord(e) && isRecord(e.response) ? e.response : undefined;
	const data = response && isRecord(response.data) ? response.data : undefined;
	const dataMsg = typeof data?.message === "string" ? data.message : "";
	const text = `${errorMessage(e)} ${dataMsg} ${JSON.stringify(data?.errors ?? "")}`;
	return /\b(line|start_line|path|position|hunk|side|diff)\b/i.test(text);
}

const isBot = (user: string, botLogin: string) => user.toLowerCase() === botLogin.toLowerCase();

/**
 * Dismiss Bumblebee's standing approvals (all, or all but those on `keepCommit`). Returns how many were dismissed, or
 * `null` when the port can't dismiss. A 422 counts as done only when the review really is no longer an approval.
 * Shared by the publisher and failure paths that have no outbox.
 */
export async function withdrawApprovals(
	gh: GitHubPort,
	owner: string,
	repo: string,
	number: number,
	a: { botLogin: string; message: string; fence?: () => void; keepCommit?: string },
): Promise<number | null> {
	const standing = async () =>
		(await gh.listReviews(owner, repo, number)).filter(
			(r) => isBot(r.user, a.botLogin) && r.state === "APPROVED" && r.commitId !== a.keepCommit,
		);
	const mine = await standing();
	if (mine.length === 0) return 0;
	if (!gh.dismissReview) return null;
	const message = redactSecrets(a.message).slice(0, 1000);
	let dismissed = 0;
	for (const r of mine) {
		a.fence?.();
		try {
			await gh.dismissReview(owner, repo, number, r.id, message);
			dismissed++;
		} catch (e: unknown) {
			if (httpStatus(e) !== 422) throw e;
			if ((await standing()).some((x) => x.id === r.id)) throw e; // a 422 that left the approval standing
		}
	}
	return dismissed;
}
