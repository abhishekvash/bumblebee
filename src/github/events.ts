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

/** A writer adds this label to force a full AI review of a PR above the size ceiling; it lasts while the label stays. */
export const FORCE_LABEL = "bumblebee:force-review";

export type Command =
	| { readonly kind: "review"; readonly full: boolean; readonly force?: boolean }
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
			/** Where the command was written: an issue comment or an inline review comment (reaction endpoint differs). */
			readonly source?: "issue" | "review";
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
	| {
			/** The force-review label was added (`on`) or removed; `by` is the sender (permission checked in the webhook). */
			readonly type: "force_label";
			readonly installationId: number;
			readonly pr: PrKey;
			readonly on: boolean;
			readonly by: string;
	  }
	| { readonly type: "push_default"; readonly installationId: number; readonly repo: string; readonly sha: string }
	| { readonly type: "ignore"; readonly reason: string };

// App bots end in [bot]; the rest are exact legacy machine-user logins (a prefix would catch e.g. "renovate-fan")
const BOT_LOGINS = /\[bot\]$|^(dependabot|dependabot-preview|renovate|github-actions)$/i;
export const isBotUser = (u: { login?: string; type?: string } | null | undefined): boolean =>
	!!u && (u.type === "Bot" || BOT_LOGINS.test(u.login ?? ""));

// biome-ignore lint/suspicious/noExplicitAny: untyped GitHub webhook payloads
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

/** Lines that are live text: outside fenced code blocks and Markdown quotes. */
function liveLines(body: string): string[] {
	const out: string[] = [];
	let fence: string | null = null;
	for (const l of body.split("\n")) {
		const f = /^\s*(`{3,}|~{3,})/.exec(l)?.[1];
		if (f && (fence === null || f.startsWith(fence))) {
			fence = fence === null ? f : null;
			continue;
		}
		if (fence === null && !/^\s*>/.test(l)) out.push(l);
	}
	return out;
}

/**
 * Parse `@bumblebee <verb> ...` (first matching line outside quotes and code; the mention must end at a word
 * boundary that isn't `-`, so `@bumblebee-dev` doesn't match). Returns undefined when the bot isn't addressed.
 */
export function parseCommand(body: string, mention: string): Command | undefined {
	const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`(^|\\s)${escaped}(?![\\w-])`, "i");
	let rest: string | undefined;
	for (const l of liveLines(body)) {
		const m = re.exec(l);
		if (m) {
			rest = l.slice(m.index + m[0].length).trim();
			break;
		}
	}
	if (rest === undefined) return undefined;
	const [verb = "", ...args] = rest.split(/\s+/);
	switch (verb.toLowerCase()) {
		case "review":
			// explicit command = full review (plan §7); `--force` also lifts the size ceiling, for this head only
			return args.some((a) => a.toLowerCase() === "--force")
				? { kind: "review", full: true, force: true }
				: { kind: "review", full: true };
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
				case "labeled":
				case "unlabeled":
					if (payload.label?.name !== FORCE_LABEL) return { type: "ignore", reason: `pull_request.${payload.action}` };
					return {
						type: "force_label",
						installationId,
						pr: snap.pr,
						on: payload.action === "labeled",
						by: payload.sender?.login ?? "",
					};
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
				source: "issue",
			};
		}
		case "pull_request_review_comment": {
			if (payload.action !== "created") return { type: "ignore", reason: "not created" };
			const author = payload.comment.user?.login ?? "";
			if (author === opts.botLogin) return { type: "ignore", reason: "own comment" };
			const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
			const pr = prKey(owner, repo, payload.pull_request.number);
			const inReplyTo = payload.comment.in_reply_to_id as number | undefined;
			const command = parseCommand(payload.comment.body ?? "", opts.mention);
			// explicit verbs (e.g. the `waive` our inline comments suggest) are commands even inside a thread;
			// a free-form mention in a thread stays a conversational reply
			if (command && (inReplyTo === undefined || command.kind !== "ask"))
				return {
					type: "comment",
					installationId,
					pr,
					commentId: payload.comment.id,
					author,
					authorIsBot: isBotUser(payload.comment.user),
					command,
					source: "review",
				};
			if (inReplyTo === undefined) return { type: "ignore", reason: "top-level review comment, not addressed" };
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
			const [owner, repo] = (payload.repository.full_name as string).split("/") as [string, string];
			// our external_id starts with the PR key (`owner/repo#n:...`): it identifies the PR even for fork heads
			// (no `pull_requests`) and when several PRs share the head
			const ext = /^([^/:#]+)\/([^/:#]+)#(\d+):/.exec((payload.check_run.external_id as string | null) ?? "");
			const fromExt =
				ext && `${ext[1]}/${ext[2]}`.toLowerCase() === `${owner}/${repo}`.toLowerCase() ? Number(ext[3]) : undefined;
			const number = fromExt ?? (payload.check_run.pull_requests?.[0]?.number as number | undefined);
			if (number === undefined) return { type: "ignore", reason: "check run without PR" };
			return {
				type: "rerequested",
				installationId,
				pr: prKey(owner, repo, number),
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
