/**
 * POST /webhooks: verify signature on the raw body → normalize → route (one durable commit) → 202.
 * Post-commit: apply aborts and cheap side effects (neutral checks for drafts, reactions). A crash before the
 * commit is safe: the delivery id was never recorded, so GitHub's redelivery or the reconciler brings it back.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { Hono } from "hono";
import { parsePrKey } from "../durable/docs.ts";
import { applyAborts, type Effect, type RouteSettings, route } from "../durable/router.ts";
import type { Log } from "../log.ts";
import type { GitHubApp } from "./app.ts";
import { normalize } from "./events.ts";

export type WebhookDeps = {
	app: GitHubApp;
	harness: Harness;
	settings: () => RouteSettings;
	mention: string;
	botLogin: string;
	log: Log;
	context: Context;
	onEffect?: (e: Effect) => void;
};

export function mountWebhooks(http: Hono, deps: WebhookDeps): void {
	http.post("/webhooks", async (c) => {
		const raw = await c.req.text();
		const ok = await deps.app.verify(raw, c.req.header("x-hub-signature-256"));
		if (!ok) return c.json({ error: "bad signature" }, 401);
		const name = c.req.header("x-github-event") ?? "";
		const delivery = c.req.header("x-github-delivery") ?? "";
		if (!delivery) return c.json({ error: "missing delivery id" }, 400);
		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(raw);
		} catch {
			return c.json({ error: "bad JSON" }, 400);
		}
		const event = normalize(name, payload, { mention: deps.mention, botLogin: deps.botLogin, appId: deps.app.appId });
		const log = deps.log.child({ delivery, event: name, type: event.type });
		if (event.type === "ignore") {
			log.debug({ reason: event.reason }, "ignored");
			return c.json({ ok: true, ignored: event.reason }, 200);
		}
		// writes that need the API but not durable state happen after the commit
		if (event.type === "comment" || event.type === "thread_reply") {
			// cheap authz for review commands: only writers can trigger reviews
			if (event.type === "comment" && event.command.kind === "review") {
				const { owner, repo } = parsePrKey(event.pr);
				const perm = await deps.app
					.installation(event.installationId)
					.permission(owner, repo, event.author)
					.catch(() => "none");
				if (!["admin", "maintain", "write"].includes(perm)) {
					await deps.app
						.installation(event.installationId)
						.addReaction(owner, repo, event.commentId, "-1", "issue")
						.catch(() => undefined);
					log.info({ author: event.author, perm }, "review command refused");
					return c.json({ ok: true, refused: "no write access" }, 200);
				}
			}
		}
		const outcome = await route(deps.harness, delivery, event, deps.settings(), deps.context);
		if (outcome.duplicate) return c.json({ ok: true, duplicate: true }, 200);
		log.info({ abort: outcome.abort, effects: outcome.effects.map((e) => e.kind) }, "routed");
		void (async () => {
			await applyAborts(deps.harness, outcome.abort, deps.context);
			for (const e of outcome.effects)
				await runEffect(deps, e).catch((err) =>
					log.warn({ err: (err as Error).message, effect: e.kind }, "effect failed"),
				);
		})();
		return c.json({ ok: true }, 202);
	});
}

async function runEffect(deps: WebhookDeps, e: Effect): Promise<void> {
	if (e.kind === "neutral_check") {
		const { owner, repo, number } = parsePrKey(e.pr);
		const gh = deps.app.installation(e.installationId);
		const ext = `${e.pr}:draft:${e.headSha}`;
		const existing = await gh.findCheckRun(owner, repo, e.headSha, ext, "Bumblebee");
		if (!existing)
			await gh.createCheckRun(owner, repo, {
				headSha: e.headSha,
				externalId: ext,
				name: "Bumblebee",
				status: "completed",
				conclusion: "neutral",
				title: e.title,
				summary: e.summary,
			});
		void number;
	} else if (e.kind === "react") {
		const { owner, repo } = parsePrKey(e.pr);
		await deps.app.installation(e.installationId).addReaction(owner, repo, e.commentId, e.reaction, e.on);
	} else deps.onEffect?.(e);
}
