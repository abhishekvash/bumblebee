/**
 * Idempotent GitHub writes. Each write is an *intent* in bb.outbox (keyed per review run), executed, then marked
 * done in its own commit. After a crash, a pending intent is RECONCILED against GitHub by hidden markers before
 * retrying, so nothing is posted twice (validated in spikes/durable-toy + spikes/github).
 *
 * The outbox is driven from inside a task phase; `commit` is the task runtime's commit.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import { type Outbox, OutboxDoc } from "../durable/docs.ts";
import { parseFps, runMarker, SUMMARY_MARKER } from "../review/render.ts";
import type { GitHubPort, ReviewComment } from "./client.ts";

type Commit = <T>(change: (tx: Tx) => T | Promise<T>, context: Context) => Promise<T>;
type Snapshot = (key: string) => Promise<Readonly<Outbox> | undefined>;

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
		this.#runKey = a.runKey;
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
		const result = await execute();
		await this.#mark(name, result);
		return result;
	}

	#mark(name: string, result: JsonObject): Promise<void> {
		return this.#commit(async (tx) => {
			(await tx.doc(OutboxDoc, this.#runKey, null)).intents[name] = { state: "done", result, at: Date.now() };
		}, this.#ctx);
	}

	/** Check Run: created once per run (external_id), updated in place. */
	async ensureCheck(headSha: string, externalId: string, title: string, summary: string): Promise<number> {
		const r = await this.#intent(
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
		return r.id as number;
	}

	async completeCheck(id: number, conclusion: string, title: string, summary: string, text: string): Promise<void> {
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
		const find = async () => {
			const all = await this.#gh.listIssueComments(this.#owner, this.#repo, this.#number);
			return all.find((c) => c.body.includes(SUMMARY_MARKER) && (c.user === this.#botLogin || this.#botLogin === "*"));
		};
		const r = await this.#intent(
			`summary.${phase}`,
			async () => {
				const c = await find();
				return c?.body.includes(runMarker(this.#runId)) && c.body === body ? { id: c.id } : undefined;
			},
			async () => {
				const c = await find();
				if (c) {
					await this.#gh.updateIssueComment(this.#owner, this.#repo, c.id, body);
					return { id: c.id };
				}
				return { id: (await this.#gh.createIssueComment(this.#owner, this.#repo, this.#number, body)).id };
			},
		);
		return r.id as number;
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
		const existing = async () => {
			const all = await this.#gh.listReviewComments(this.#owner, this.#repo, this.#number);
			const m = new Map<string, number>();
			for (const c of all)
				if (c.user === this.#botLogin || this.#botLogin === "*") for (const fp of parseFps(c.body)) m.set(fp, c.id);
			return m;
		};
		for (let i = 0; i < comments.length; i += CHUNK) {
			const chunk = comments.slice(i, i + CHUNK);
			const name = `review.chunk.${i / CHUNK}`;
			const result = await this.#intent(
				name,
				async () => {
					const have = await existing();
					return chunk.every((c) => c.fps.every((fp) => have.has(fp)))
						? { ids: chunk.map((c) => have.get(c.fps[0]!)!), rejected: [] as string[][] }
						: undefined;
				},
				async () => {
					const have = await existing(); // partial crash: skip anything already there
					const todo = chunk.filter((c) => !c.fps.every((fp) => have.has(fp)));
					const bad: string[][] = [];
					const post = async (list: typeof todo): Promise<void> => {
						if (list.length === 0) return;
						try {
							await this.#gh.createReview(this.#owner, this.#repo, this.#number, {
								commitId: headSha,
								body: `${reviewBody}\n${runMarker(this.#runId)}`,
								comments: list.map((c) => c.comment),
							});
						} catch (e) {
							if ((e as { status?: number }).status !== 422) throw e;
							if (list.length === 1) {
								bad.push(list[0]!.fps);
								return;
							}
							const mid = Math.floor(list.length / 2);
							await post(list.slice(0, mid));
							await post(list.slice(mid));
						}
					};
					await post(todo);
					await new Promise((r) => setTimeout(r, 1000)); // pace mutations (secondary rate limits)
					const after = await existing();
					return { ids: chunk.map((c) => after.get(c.fps[0]!) ?? 0), rejected: bad };
				},
			);
			const ids = result.ids as number[];
			chunk.forEach((c, j) => {
				if (ids[j]) for (const fp of c.fps) posted.set(fp, ids[j]!);
			});
			rejected.push(...(result.rejected as string[][]));
		}
		return { posted, rejected };
	}

	/** Reply "✅ Fixed" and resolve the thread; idempotent per fingerprint. */
	async resolveFixed(fp: string, commentId: number, threadId: string, headSha: string): Promise<void> {
		await this.#intent(
			`resolve.${fp}`,
			async () => undefined,
			async () => {
				await this.#gh.replyToComment(
					this.#owner,
					this.#repo,
					this.#number,
					commentId,
					`✅ Fixed in \`${headSha.slice(0, 7)}\`.\n${runMarker(this.#runId)}`,
				);
				await this.#gh.resolveThread(threadId);
				return { ok: true };
			},
		);
	}
}
