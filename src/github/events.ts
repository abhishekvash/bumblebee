/**
 * Webhook payload → normalized event. Pure: payload only, no API calls.
 * Permission checks for comment commands happen later, in the webhook pre-step (they need the API).
 */
import { z } from "zod";
import { FORCE_LABEL } from "../config/constants.ts";
import { type PrKey, prKey } from "../core/pr-key.ts";

export { FORCE_LABEL };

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
	| {
			readonly type: "closed";
			readonly snap: PrSnapshot;
			readonly merged: boolean;
			readonly mergeSha?: string;
			readonly defaultBranch?: string;
			readonly cloneUrl?: string;
	  }
	| {
			readonly type: "push_default";
			readonly installationId: number;
			readonly repo: string;
			readonly defaultBranch: string;
			readonly cloneUrl: string;
			readonly beforeSha: string;
			readonly afterSha: string;
	  }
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
	| { readonly type: "ignore"; readonly reason: string };

// App bots end in [bot]; the rest are exact machine-user logins (a prefix would catch e.g. "renovate-fan")
const BOT_LOGINS = /\[bot\]$|^(dependabot|dependabot-preview|renovate|github-actions)$/i;
export const isBotUser = (
	u: { login?: string | null | undefined; type?: string | null | undefined } | null | undefined,
): boolean => Boolean(u) && (u?.type === "Bot" || BOT_LOGINS.test(u?.login ?? ""));

// Non-strict webhook schemas (GitHub payloads include many extra fields and nullable user/body/external_id fields)
const UserSchema = z
	.object({
		login: z.string().optional(),
		type: z.string().optional(),
	})
	.nullable()
	.optional();

const RepoFullNameSchema = z.string().refine((s) => {
	const parts = s.split("/");
	return parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
}, "expected owner/repo");

const RepoSchema = z.object({
	full_name: RepoFullNameSchema,
	default_branch: z.string().nullable().optional(),
	clone_url: z.string().nullable().optional(),
});
const InstallationEnvelope = z.object({
	installation: z.object({ id: z.number() }).nullable().optional(),
});

const PullRequestPayload = z.object({
	action: z.string(),
	repository: RepoSchema,
	sender: UserSchema,
	label: z.object({ name: z.string().optional() }).nullable().optional(),
	changes: z.object({ base: z.unknown().optional() }).optional(),
	pull_request: z.object({
		number: z.number(),
		head: z.object({ sha: z.string() }),
		base: z.object({ sha: z.string(), ref: z.string() }),
		user: UserSchema,
		draft: z.boolean().nullable().optional(),
		merged: z.boolean().nullable().optional(),
		merge_commit_sha: z.string().nullable().optional(),
		title: z.string().nullable().optional(),
		body: z.string().nullable().optional(),
	}),
});

const PushPayload = z.object({
	ref: z.string(),
	before: z.string(),
	after: z.string(),
	deleted: z.boolean().optional(),
	repository: RepoSchema,
});

const IssueCommentPayload = z.object({
	action: z.string(),
	repository: RepoSchema,
	issue: z.object({
		number: z.number(),
		pull_request: z.unknown().optional(),
	}),
	comment: z.object({
		id: z.number(),
		body: z.string().nullable().optional(),
		user: UserSchema,
	}),
});

const ReviewCommentPayload = z.object({
	action: z.string(),
	repository: RepoSchema,
	pull_request: z.object({ number: z.number() }),
	comment: z.object({
		id: z.number(),
		body: z.string().nullable().optional(),
		user: UserSchema,
		in_reply_to_id: z.number().nullable().optional(),
	}),
});

const CheckRunPayload = z.object({
	action: z.string(),
	repository: RepoSchema,
	check_run: z.object({
		head_sha: z.string(),
		external_id: z.string().nullable().optional(),
		app: z.object({ id: z.number().optional() }).nullable().optional(),
		pull_requests: z.array(z.object({ number: z.number() })).optional(),
	}),
});

function splitRepo(fullName: string): [owner: string, repo: string] {
	const [owner = "", repo = ""] = fullName.split("/");
	return [owner, repo];
}

function snapshot(installationId: number, payload: z.infer<typeof PullRequestPayload>): PrSnapshot {
	const pr = payload.pull_request;
	const [owner, repo] = splitRepo(payload.repository.full_name);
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
		draft: Boolean(pr.draft),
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
			// explicit command = full review; `--force` also lifts the size ceiling, for this head only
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
	payload: unknown,
	opts: { mention: string; botLogin: string; appId?: number },
): BbEvent {
	const env = InstallationEnvelope.parse(payload);
	const installationId = env.installation?.id;
	if (installationId === undefined) return { type: "ignore", reason: "no installation" };
	switch (name) {
		case "pull_request": {
			const p = PullRequestPayload.parse(payload);
			const snap = snapshot(installationId, p);
			switch (p.action) {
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
					return p.changes?.base
						? { type: "pr", action: "base_changed", snap }
						: { type: "pr", action: "edited_meta", snap };
				case "labeled":
				case "unlabeled":
					if (p.label?.name !== FORCE_LABEL) return { type: "ignore", reason: `pull_request.${p.action}` };
					return {
						type: "force_label",
						installationId,
						pr: snap.pr,
						on: p.action === "labeled",
						by: p.sender?.login ?? "",
					};
				case "closed":
					return {
						type: "closed",
						snap,
						merged: Boolean(p.pull_request.merged),
						...(p.pull_request.merge_commit_sha ? { mergeSha: p.pull_request.merge_commit_sha } : {}),
						...(p.repository.default_branch ? { defaultBranch: p.repository.default_branch } : {}),
						...(p.repository.clone_url ? { cloneUrl: p.repository.clone_url } : {}),
					};
				default:
					return { type: "ignore", reason: `pull_request.${p.action}` };
			}
		}
		case "push": {
			const p = PushPayload.parse(payload);
			const def = p.repository.default_branch;
			if (p.deleted || !def || p.ref !== `refs/heads/${def}` || /^0+$/.test(p.after)) {
				return { type: "ignore", reason: `push:${p.ref}` };
			}
			return {
				type: "push_default",
				installationId,
				repo: p.repository.full_name,
				defaultBranch: def,
				cloneUrl: p.repository.clone_url ?? `https://github.com/${p.repository.full_name}.git`,
				beforeSha: p.before,
				afterSha: p.after,
			};
		}
		case "issue_comment": {
			const p = IssueCommentPayload.parse(payload);
			if (p.action !== "created" || !p.issue.pull_request) return { type: "ignore", reason: "not a PR comment" };
			const author = p.comment.user?.login ?? "";
			if (author === opts.botLogin) return { type: "ignore", reason: "own comment" };
			const command = parseCommand(p.comment.body ?? "", opts.mention);
			if (!command) return { type: "ignore", reason: "not addressed" };
			const [owner, repo] = splitRepo(p.repository.full_name);
			return {
				type: "comment",
				installationId,
				pr: prKey(owner, repo, p.issue.number),
				commentId: p.comment.id,
				author,
				authorIsBot: isBotUser(p.comment.user),
				command,
				source: "issue",
			};
		}
		case "pull_request_review_comment": {
			const p = ReviewCommentPayload.parse(payload);
			if (p.action !== "created") return { type: "ignore", reason: "not created" };
			const author = p.comment.user?.login ?? "";
			if (author === opts.botLogin) return { type: "ignore", reason: "own comment" };
			const [owner, repo] = splitRepo(p.repository.full_name);
			const pr = prKey(owner, repo, p.pull_request.number);
			const inReplyTo = p.comment.in_reply_to_id ?? undefined;
			const command = parseCommand(p.comment.body ?? "", opts.mention);
			// explicit verbs (e.g. the `waive` our inline comments suggest) are commands even inside a thread;
			// a free-form mention in a thread stays a conversational reply
			if (command && (inReplyTo === undefined || command.kind !== "ask"))
				return {
					type: "comment",
					installationId,
					pr,
					commentId: p.comment.id,
					author,
					authorIsBot: isBotUser(p.comment.user),
					command,
					source: "review",
				};
			if (inReplyTo === undefined) return { type: "ignore", reason: "top-level review comment, not addressed" };
			return {
				type: "thread_reply",
				installationId,
				pr,
				commentId: p.comment.id,
				inReplyTo,
				author,
				authorIsBot: isBotUser(p.comment.user),
				body: p.comment.body ?? "",
			};
		}
		case "check_run": {
			const p = CheckRunPayload.parse(payload);
			if (p.action !== "rerequested") return { type: "ignore", reason: `check_run.${p.action}` };
			if (opts.appId !== undefined && p.check_run.app?.id !== opts.appId)
				return { type: "ignore", reason: "other app" };
			const [owner, repo] = splitRepo(p.repository.full_name);
			// our external_id starts with the PR key (`owner/repo#n:...`): it identifies the PR even for fork heads
			// (no `pull_requests`) and when several PRs share the head
			const ext = /^([^/:#]+)\/([^/:#]+)#(\d+):/.exec(p.check_run.external_id ?? "");
			const fromExt =
				ext && `${ext[1]}/${ext[2]}`.toLowerCase() === `${owner}/${repo}`.toLowerCase() ? Number(ext[3]) : undefined;
			const number = fromExt ?? p.check_run.pull_requests?.[0]?.number;
			if (number === undefined) return { type: "ignore", reason: "check run without PR" };
			return {
				type: "rerequested",
				installationId,
				pr: prKey(owner, repo, number),
				headSha: p.check_run.head_sha,
			};
		}
		default:
			return { type: "ignore", reason: `event ${name}` };
	}
}
