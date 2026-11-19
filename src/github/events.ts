/**
 * Webhook payload → normalized event. Pure: payload only, no API calls.
 * Permission checks for comment commands happen later, in the router's async pre-step (they need the API).
 */
import { type PrKey, prKey } from "../durable/docs.ts";

export type PrSnapshot = {
	readonly installationId: number;
	readonly pr: PrKey;
	readonly owner: string;
	readonly repo: string;
	readonly number: number;
	readonly headSha: string;
	readonly baseSha: string;
	readonly baseRef: string;
	readonly author: string;
	readonly authorIsBot: boolean;
	readonly draft: boolean;
	readonly title: string;
	readonly body: string;
};

export type Command =
	| { readonly kind: "review"; readonly full: boolean }
	| { readonly kind: "waive"; readonly fp: string; readonly reason: string }
	| { readonly kind: "atlas"; readonly feature: string }
	| { readonly kind: "forget"; readonly id: string }
	| { readonly kind: "ask"; readonly text: string };

export type BbEvent =
	| {
			readonly type: "pr";
			readonly action: "opened" | "push" | "ready" | "reopened" | "base_changed" | "draft" | "edited_meta";
			readonly snap: PrSnapshot;
	  }
	| { readonly type: "closed"; readonly snap: PrSnapshot; readonly merged: boolean; readonly mergeSha: string | null }
	| {
			readonly type: "comment";
			readonly installationId: number;
			readonly pr: PrKey;
			readonly commentId: number;
			readonly author: string;
			readonly authorIsBot: boolean;
			readonly command: Command;
	  }
	| {
			readonly type: "thread_reply";
			readonly installationId: number;
			readonly pr: PrKey;
			readonly commentId: number;
			readonly inReplyTo: number;
			readonly author: string;
			readonly authorIsBot: boolean;
			readonly body: string;
	  }
	| { readonly type: "rerequested"; readonly installationId: number; readonly pr: PrKey; readonly headSha: string }
	| { readonly type: "push_default"; readonly installationId: number; readonly repo: string; readonly sha: string }
	| { readonly type: "ignore"; readonly reason: string };

const BOT_LOGINS = /\[bot\]$|^(dependabot|renovate|github-actions)/i;
export const isBotUser = (u: { login?: string; type?: string } | null | undefined): boolean =>
	!!u && (u.type === "Bot" || BOT_LOGINS.test(u.login ?? ""));

type Json = Record<string, any>;

function snapshot(installationId: number, payload: Json): PrSnapshot {
	const pr = payload.pull_request as Json;
	const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
	return {
		installationId,
		pr: prKey(owner, repo, pr.number),
		owner,
		repo,
		number: pr.number,
		headSha: pr.head.sha,
		baseSha: pr.base.sha,
		baseRef: pr.base.ref,
		author: pr.user?.login ?? "",
		authorIsBot: isBotUser(pr.user),
		draft: !!pr.draft,
		title: pr.title ?? "",
		body: pr.body ?? "",
	};
}

/** Parse `@bumblebee <verb> ...` (first matching line). Returns undefined when the bot isn't addressed. */
export function parseCommand(body: string, mention: string): Command | undefined {
	const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const line = body.split("\n").find((l) => new RegExp(`(^|\\s)${escaped}\\b`, "i").test(l));
	if (!line) return undefined;
	const rest = line.slice(line.toLowerCase().indexOf(mention.toLowerCase()) + mention.length).trim();
	const [verb = "", ...args] = rest.split(/\s+/);
	switch (verb.toLowerCase()) {
		case "review":
			return { kind: "review", full: true }; // explicit command = full review (plan §7)
		case "waive": {
			const [fp, ...reason] = args;
			return fp ? { kind: "waive", fp, reason: reason.join(" ") } : { kind: "ask", text: rest };
		}
		case "atlas":
			return { kind: "atlas", feature: args.join(" ") };
		case "forget":
			return args[0] ? { kind: "forget", id: args[0] } : { kind: "ask", text: rest };
		default:
			return { kind: "ask", text: rest };
	}
}

export function normalize(
	name: string,
	payload: Json,
	opts: { mention: string; botLogin: string; appId?: number },
): BbEvent {
	const installationId = payload.installation?.id as number | undefined;
	if (installationId === undefined) return { type: "ignore", reason: "no installation" };
	switch (name) {
		case "pull_request": {
			const snap = snapshot(installationId, payload);
			switch (payload.action) {
				case "opened":
					return { type: "pr", action: snap.draft ? "draft" : "opened", snap };
				case "synchronize":
					return { type: "pr", action: snap.draft ? "draft" : "push", snap };
				case "ready_for_review":
					return { type: "pr", action: "ready", snap };
				case "converted_to_draft":
					return { type: "pr", action: "draft", snap };
				case "reopened":
					return { type: "pr", action: snap.draft ? "draft" : "reopened", snap };
				case "edited":
					return payload.changes?.base
						? { type: "pr", action: "base_changed", snap }
						: { type: "pr", action: "edited_meta", snap };
				case "closed":
					return {
						type: "closed",
						snap,
						merged: !!payload.pull_request.merged,
						mergeSha: payload.pull_request.merge_commit_sha ?? null,
					};
				default:
					return { type: "ignore", reason: `pull_request.${payload.action}` };
			}
		}
		case "issue_comment": {
			if (payload.action !== "created" || !payload.issue?.pull_request)
				return { type: "ignore", reason: "not a PR comment" };
			const author = payload.comment.user?.login ?? "";
			if (author === opts.botLogin) return { type: "ignore", reason: "own comment" };
			const command = parseCommand(payload.comment.body ?? "", opts.mention);
			if (!command) return { type: "ignore", reason: "not addressed" };
			const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
			return {
				type: "comment",
				installationId,
				pr: prKey(owner, repo, payload.issue.number),
				commentId: payload.comment.id,
				author,
				authorIsBot: isBotUser(payload.comment.user),
				command,
			};
		}
		case "pull_request_review_comment": {
			if (payload.action !== "created") return { type: "ignore", reason: "not created" };
			const author = payload.comment.user?.login ?? "";
			if (author === opts.botLogin) return { type: "ignore", reason: "own comment" };
			const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
			const pr = prKey(owner, repo, payload.pull_request.number);
			const inReplyTo = payload.comment.in_reply_to_id as number | undefined;
			if (inReplyTo === undefined) {
				const command = parseCommand(payload.comment.body ?? "", opts.mention);
				return command
					? {
							type: "comment",
							installationId,
							pr,
							commentId: payload.comment.id,
							author,
							authorIsBot: isBotUser(payload.comment.user),
							command,
						}
					: { type: "ignore", reason: "top-level review comment, not addressed" };
			}
			return {
				type: "thread_reply",
				installationId,
				pr,
				commentId: payload.comment.id,
				inReplyTo,
				author,
				authorIsBot: isBotUser(payload.comment.user),
				body: payload.comment.body ?? "",
			};
		}
		case "check_run": {
			if (payload.action !== "rerequested") return { type: "ignore", reason: `check_run.${payload.action}` };
			if (opts.appId !== undefined && payload.check_run.app?.id !== opts.appId)
				return { type: "ignore", reason: "other app" };
			const prRef = payload.check_run.pull_requests?.[0];
			if (!prRef) return { type: "ignore", reason: "check run without PR" };
			const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
			return {
				type: "rerequested",
				installationId,
				pr: prKey(owner, repo, prRef.number),
				headSha: payload.check_run.head_sha,
			};
		}
		case "push": {
			const ref = payload.ref as string;
			const def = `refs/heads/${payload.repository.default_branch}`;
			if (ref !== def || payload.deleted) return { type: "ignore", reason: "not default branch" };
			return { type: "push_default", installationId, repo: payload.repository.full_name, sha: payload.after };
		}
		default:
			return { type: "ignore", reason: `event ${name}` };
	}
}
