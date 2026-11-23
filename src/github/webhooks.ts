/**
 * POST /webhooks: verify signature on the raw body → normalize → route (one durable commit) → 202.
 * Post-commit: apply aborts and cheap side effects (neutral checks for drafts, reactions). A crash before the
 * commit is safe: the delivery id was never recorded, so GitHub's redelivery or the reconciler brings it back.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { errorMessage, httpStatus, isRecord, serializeError } from "../core/errors.ts";
import { KeyedQueue } from "../core/keyed-queue.ts";
import { parsePrKey } from "../core/pr-key.ts";
import { PrStateDoc } from "../durable/docs.ts";
import { applyAborts, type Effect, type RouteSettings, route, routeAtlas } from "../durable/router.ts";
import type { Log } from "../log.ts";
import type { GitHubApp } from "./app.ts";
import { type BbEvent, isBotUser, normalize } from "./events.ts";

/** GitHub caps webhook payloads at 25 MB; anything larger is not GitHub. Enforced on the stream, before buffering. */
const MAX_BODY = 25 << 20;

export type WebhookDeps = {
	app: GitHubApp;
	harness: Harness;
	settings: () => RouteSettings;
	mention: string;
	botLogin: string;
	log: Log;
	context: Context;
};

export function mountWebhooks(http: Hono, deps: WebhookDeps): void {
	const limit = bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: "payload too large" }, 413) });
	http.post("/webhooks", limit, async (c) => {
		const raw = await c.req.text();
		const ok = await deps.app.verify(raw, c.req.header("x-hub-signature-256"));
		if (!ok) return c.json({ error: "bad signature" }, 401);
		const name = c.req.header("x-github-event") ?? "";
		const delivery = c.req.header("x-github-delivery") ?? "";
		if (!delivery) return c.json({ error: "missing delivery id" }, 400);
		let event: BbEvent;
		try {
			const payload: unknown = JSON.parse(raw);
			if (!isRecord(payload)) throw new Error("not an object");
			event = normalize(name, payload, {
				mention: deps.mention,
				botLogin: deps.botLogin,
				appId: deps.app.appId,
			});
		} catch (e: unknown) {
			deps.log.warn({ delivery, event: name, err: errorMessage(e) }, "malformed webhook payload");
			return c.json({ error: "malformed payload" }, 400);
		}
		const log = deps.log.child({ delivery, event: name, type: event.type });
		if (event.type === "ignore") {
			log.debug({ reason: event.reason }, "ignored");
			return c.json({ ok: true, ignored: event.reason }, 200);
		}
		if (event.type === "push_default") {
			const settings = deps.settings();
			if (!settings.atlasEnabled) {
				log.debug({ repo: event.repo }, "push_default ignored (atlas disabled)");
				return c.json({ ok: true, ignored: "atlas disabled" }, 200);
			}
			const out = await routeAtlas(
				deps.harness,
				delivery,
				{
					kind: "push_default",
					installationId: event.installationId,
					repo: event.repo,
					defaultBranch: event.defaultBranch,
					cloneUrl: event.cloneUrl,
				},
				settings,
				deps.context,
			);
			if (out.duplicate) return c.json({ ok: true, duplicate: true }, 200);
			log.info({ repo: event.repo, queued: out.queued }, "routed atlas push");
			return c.json({ ok: true }, 202);
		}
		// the force-review label counts only from a writer: GitHub lets triage users label PRs too. Removing it needs no
		// check (it only lowers what the PR may spend)
		if (event.type === "force_label" && event.on) {
			const { owner, repo } = parsePrKey(event.pr);
			let perm: string;
			try {
				perm = await deps.app.installation(event.installationId).permission(owner, repo, event.by);
			} catch (err: unknown) {
				// a lookup failure is not a denial: nothing is recorded, so a redelivery can retry it
				log.warn({ err: errorMessage(err), by: event.by }, "permission lookup failed (force label)");
				return c.json({ error: "permission lookup failed" }, 503);
			}
			if (!["admin", "maintain", "write"].includes(perm)) {
				log.info({ by: event.by, perm }, "force-review label ignored: no write access");
				return c.json({ ok: true, refused: "no write access" }, 200);
			}
		}
		// writes that need the API but not durable state happen after the commit
		if (event.type === "comment" || event.type === "thread_reply") {
			// cheap authz for review commands: only writers can trigger reviews
			if (event.type === "comment" && event.command.kind === "review") {
				const { owner, repo, number } = parsePrKey(event.pr);
				const gh = deps.app.installation(event.installationId);
				const on = event.source ?? "issue";
				let perm: string;
				try {
					perm = await gh.permission(owner, repo, event.author);
				} catch (err: unknown) {
					// a lookup failure is not a denial: nothing is recorded, so a redelivery can retry it
					log.warn({ err: errorMessage(err), author: event.author }, "permission lookup failed");
					await gh.addReaction(owner, repo, event.commentId, "confused", on).catch(() => undefined);
					return c.json({ error: "permission lookup failed" }, 503);
				}
				if (!["admin", "maintain", "write"].includes(perm)) {
					await gh.addReaction(owner, repo, event.commentId, "-1", on).catch(() => undefined);
					log.info({ author: event.author, perm }, "review command refused");
					return c.json({ ok: true, refused: "no write access" }, 200);
				}
				// a PR the app hasn't seen yet has no head/base: seed its state from GitHub before queueing the review
				const st = await deps.harness.snapshot(PrStateDoc, event.pr, deps.context);
				if (!st || st.headSha === "") {
					let p: Awaited<ReturnType<typeof gh.pull>>;
					try {
						p = await gh.pull(owner, repo, number);
					} catch (err: unknown) {
						await gh.addReaction(owner, repo, event.commentId, "confused", on).catch(() => undefined);
						if (httpStatus(err) === 404) {
							log.info({ pr: event.pr }, "PR not found during review command seed");
							return c.json({ ok: true, ignored: "PR not found" }, 200);
						}
						// GitHub does not auto-retry webhooks; 503 marks the delivery failed for manual redelivery, and
						// the confused reaction gives the requester an immediate signal.
						log.warn({ err: serializeError(err), pr: event.pr }, "PR fetch failed during review command seed");
						return c.json({ error: "pull request lookup failed" }, 503);
					}
					// a closed PR the app never saw: nothing to review (the command would allocate a review of nothing)
					if (p.state !== "open") {
						await gh.addReaction(owner, repo, event.commentId, "confused", on).catch(() => undefined);
						return c.json({ ok: true, ignored: "closed PR" }, 200);
					}
					await route(
						deps.harness,
						`${name}:${event.pr}:${event.commentId}:seed`,
						{
							type: "pr",
							action: p.draft ? "draft" : "opened",
							snap: {
								installationId: event.installationId,
								pr: event.pr,
								owner,
								repo,
								number,
								headSha: p.headSha,
								baseSha: p.baseSha,
								baseRef: p.baseRef,
								author: p.author,
								authorIsBot: isBotUser({ login: p.author, type: p.authorType }),
								draft: p.draft,
								title: p.title,
								body: p.body,
							},
						},
						deps.settings(),
						deps.context,
					);
					// the seed queued an `opened` review; the command below then promotes that pending review (priority,
					// full, AI on) instead of adding a second one
				}
			}
		}
		// comments dedupe by their (signed) comment id, so a replayed body under a new delivery id is a duplicate
		const key =
			event.type === "comment" || event.type === "thread_reply" ? `${name}:${event.pr}:${event.commentId}` : delivery;
		const outcome = await route(deps.harness, key, event, deps.settings(), deps.context);
		if (outcome.duplicate) return c.json({ ok: true, duplicate: true }, 200);
		log.info({ abort: outcome.abort, effects: outcome.effects.map((e) => e.kind) }, "routed");
		void (async () => {
			await applyAborts(deps.harness, outcome.abort, deps.context);
			for (const e of outcome.effects)
				await runEffect(deps.app, deps.harness, deps.context, e).catch((err: unknown) =>
					log.warn({ err: serializeError(err), effect: e.kind }, "effect failed"),
				);
		})().catch((err: unknown) => log.warn({ err: serializeError(err) }, "post-commit background work failed"));
		return c.json({ ok: true }, 202);
	});
}

/** Post-commit route effects (GitHub API writes that need no durable state). */
export async function runEffect(app: GitHubApp, harness: Harness, context: Context, e: Effect): Promise<void> {
	switch (e.kind) {
		case "neutral_check":
			await postDraftCheck(app, harness, context, e);
			break;
		case "react": {
			const { owner, repo } = parsePrKey(e.pr);
			await app.installation(e.installationId).addReaction(owner, repo, e.commentId, e.reaction, e.on);
			break;
		}
	}
}

/**
 * The draft placeholder check. It has its own name (`Bumblebee (draft)`), never the gate's: GitHub keeps one result
 * per check name per commit, so a late placeholder must not be able to override the real review's gate. Serialized
 * per PR and fenced on the current state (the PR may have been marked ready or pushed since the effect was made);
 * every caller (webhooks, reconcile) goes through here.
 */
const draftQueue = new KeyedQueue();
export const DRAFT_CHECK_NAME = "Bumblebee (draft)";
export function postDraftCheck(
	app: GitHubApp,
	harness: Harness,
	context: Context,
	e: Extract<Effect, { kind: "neutral_check" }>,
): Promise<void> {
	return draftQueue.run(e.pr, async () => {
		const st = await harness.snapshot(PrStateDoc, e.pr, context);
		if (!st?.draft || st.closed || st.headSha !== e.headSha) return;
		const { owner, repo } = parsePrKey(e.pr);
		const gh = app.installation(e.installationId);
		const ext = `${e.pr}:draft:${e.headSha}`;
		if (!(await gh.findCheckRun(owner, repo, e.headSha, ext, DRAFT_CHECK_NAME)))
			await gh.createCheckRun(owner, repo, {
				headSha: e.headSha,
				externalId: ext,
				name: DRAFT_CHECK_NAME,
				status: "completed",
				conclusion: "neutral",
				title: e.title,
				summary: e.summary,
			});
	});
}
