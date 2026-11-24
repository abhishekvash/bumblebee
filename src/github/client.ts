/**
 * GitHub access behind one small interface, so the review pipeline can run against:
 *   - a GitHub App installation (production),
 *   - an in-memory fake (tests).
 */
import { Octokit as Core } from "@octokit/core";
import { paginateGraphQL } from "@octokit/plugin-paginate-graphql";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { restEndpointMethods } from "@octokit/plugin-rest-endpoint-methods";
import { httpStatus } from "../core/errors.ts";

export const Octokit = Core.plugin(restEndpointMethods, paginateRest, paginateGraphQL);
export type Octo = InstanceType<typeof Octokit>;

export type CheckConclusion =
	| "action_required"
	| "cancelled"
	| "failure"
	| "neutral"
	| "success"
	| "skipped"
	| "stale"
	| "timed_out";

export type RepoPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export type ReviewComment = {
	path: string;
	body: string;
	line: number;
	side: "LEFT" | "RIGHT";
	start_line?: number;
	start_side?: "LEFT" | "RIGHT";
};

export type PullInfo = {
	number: number;
	state: "open" | "closed";
	merged: boolean;
	mergeSha?: string;
	draft: boolean;
	headSha: string;
	headRef: string;
	baseSha: string;
	baseRef: string;
	author: string;
	authorType: string;
	title: string;
	body: string;
	cloneUrl: string;
	/** The repo's default branch (stacked PRs read config from it, not from their parent PR's branch). */
	defaultBranch?: string;
	/** The PR's current label names (absent when the source doesn't report them). */
	labels?: string[];
	/** The head branch lives in another repository (or its repository was deleted). Absent when unknown. */
	fork?: boolean;
};

/** One submitted review: GitHub's `state` and the commit it was submitted against. */
export type ReviewInfo = {
	id: number;
	body: string;
	user: string;
	state?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
	commitId?: string | null;
};

export type Thread = {
	id: string;
	isResolved: boolean;
	resolvedBy?: string | null;
	firstCommentId: number;
	firstBody: string;
	replies: { author: string; body: string }[];
};

/** Everything the pipeline writes or reads on GitHub. */
export interface GitHubPort {
	token(): Promise<string>;
	pull(owner: string, repo: string, number: number): Promise<PullInfo>;
	defaultBranchHead?(owner: string, repo: string, branch: string): Promise<string | undefined>;
	updatePullBody?(owner: string, repo: string, number: number, body: string): Promise<void>;
	listOpenPulls(owner: string, repo: string): Promise<PullInfo[]>;
	permission(owner: string, repo: string, user: string): Promise<RepoPermission>;
	createReview(
		owner: string,
		repo: string,
		number: number,
		args: { commitId: string; body: string; comments: ReviewComment[] },
	): Promise<{ id: number }>;
	listReviewComments(
		owner: string,
		repo: string,
		number: number,
	): Promise<{ id: number; body: string; user: string; inReplyTo: number | null; path: string; line: number | null }[]>;
	listReviews(owner: string, repo: string, number: number): Promise<ReviewInfo[]>;
	/** Submit an APPROVE review on `commitId`. Optional: ports without it never auto-approve. */
	approvePull?(
		owner: string,
		repo: string,
		number: number,
		args: { commitId: string; body: string },
	): Promise<{ id: number }>;
	/** Dismiss a review (used to withdraw Bumblebee's own approval). */
	dismissReview?(owner: string, repo: string, number: number, reviewId: number, message: string): Promise<void>;
	replyToComment(owner: string, repo: string, number: number, commentId: number, body: string): Promise<{ id: number }>;
	listIssueComments(owner: string, repo: string, number: number): Promise<{ id: number; body: string; user: string }[]>;
	createIssueComment(owner: string, repo: string, number: number, body: string): Promise<{ id: number }>;
	updateIssueComment(owner: string, repo: string, id: number, body: string): Promise<void>;
	addReaction(
		owner: string,
		repo: string,
		commentId: number,
		content: "+1" | "-1" | "eyes" | "rocket" | "confused",
		kind: "issue" | "review",
	): Promise<void>;
	reviewThreads(owner: string, repo: string, number: number): Promise<Thread[]>;
	resolveThread(threadId: string): Promise<boolean>;
	createCheckRun(
		owner: string,
		repo: string,
		args: {
			headSha: string;
			externalId: string;
			name: string;
			status: "queued" | "in_progress" | "completed";
			conclusion?: CheckConclusion;
			title: string;
			summary: string;
			text?: string;
		},
	): Promise<{ id: number }>;
	updateCheckRun(
		owner: string,
		repo: string,
		id: number,
		args: {
			status: "in_progress" | "completed";
			conclusion?: CheckConclusion;
			title: string;
			summary: string;
			text?: string;
		},
	): Promise<void>;
	findCheckRun(
		owner: string,
		repo: string,
		headSha: string,
		externalId: string,
		name: string,
	): Promise<{ id: number; status: string } | undefined>;
}

const REVIEW_STATES: ReadonlySet<string> = new Set([
	"APPROVED",
	"CHANGES_REQUESTED",
	"COMMENTED",
	"DISMISSED",
	"PENDING",
]);

const VALID_PERMS: ReadonlySet<string> = new Set<RepoPermission>([
	"admin",
	"maintain",
	"write",
	"triage",
	"read",
	"none",
]);

export class OctokitPort implements GitHubPort {
	readonly #octo: Octo;
	/** Raw client for rare calls outside the port (learnings PR). */
	readonly octokit: Octo;
	readonly #token: () => Promise<string>;
	readonly #appId: number | undefined;
	constructor(octo: Octo, token: () => Promise<string>, appId?: number) {
		this.#octo = octo;
		this.octokit = octo;
		this.#token = token;
		this.#appId = appId;
	}

	token(): Promise<string> {
		return this.#token();
	}

	async pull(owner: string, repo: string, number: number): Promise<PullInfo> {
		const { data: p } = await this.#octo.rest.pulls.get({ owner, repo, pull_number: number });
		return toPull(p);
	}

	async defaultBranchHead(owner: string, repo: string, branch: string): Promise<string | undefined> {
		try {
			const { data } = await this.#octo.rest.git.getRef({ owner, repo, ref: `heads/${branch}` });
			return data.object.sha;
		} catch (e: unknown) {
			if (httpStatus(e) === 404) return undefined;
			throw e;
		}
	}

	async updatePullBody(owner: string, repo: string, number: number, body: string): Promise<void> {
		await this.#octo.rest.pulls.update({ owner, repo, pull_number: number, body });
	}

	async listOpenPulls(owner: string, repo: string): Promise<PullInfo[]> {
		const all = await this.#octo.paginate(this.#octo.rest.pulls.list, { owner, repo, state: "open", per_page: 100 });
		return all.map(toPull);
	}

	async permission(owner: string, repo: string, user: string): Promise<RepoPermission> {
		try {
			const { data } = await this.#octo.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: user });
			// `permission` is always the base level; `role_name` can be a custom role name (e.g. "security-writer")
			return VALID_PERMS.has(data.permission) ? (data.permission as RepoPermission) : "none";
		} catch (e: unknown) {
			if (httpStatus(e) === 404) return "none";
			throw e;
		}
	}

	async createReview(
		owner: string,
		repo: string,
		number: number,
		args: { commitId: string; body: string; comments: ReviewComment[] },
	) {
		const { data } = await this.#octo.rest.pulls.createReview({
			owner,
			repo,
			pull_number: number,
			commit_id: args.commitId,
			event: "COMMENT",
			body: args.body,
			comments: args.comments,
		});
		return { id: Number(data.id) };
	}

	async listReviewComments(owner: string, repo: string, number: number) {
		const all = await this.#octo.paginate(this.#octo.rest.pulls.listReviewComments, {
			owner,
			repo,
			pull_number: number,
			per_page: 100,
		});
		return all.map((c) => ({
			id: Number(c.id),
			body: c.body,
			user: c.user?.login ?? "",
			inReplyTo: c.in_reply_to_id != null ? Number(c.in_reply_to_id) : null,
			path: c.path,
			line: c.line ?? null,
		}));
	}

	async listReviews(owner: string, repo: string, number: number) {
		const all = await this.#octo.paginate(this.#octo.rest.pulls.listReviews, {
			owner,
			repo,
			pull_number: number,
			per_page: 100,
		});
		return all.map((r): ReviewInfo => ({
			id: Number(r.id),
			body: r.body ?? "",
			user: r.user?.login ?? "",
			...(REVIEW_STATES.has(r.state) ? { state: r.state as NonNullable<ReviewInfo["state"]> } : {}),
			commitId: r.commit_id ?? null,
		}));
	}

	async approvePull(owner: string, repo: string, number: number, args: { commitId: string; body: string }) {
		const { data } = await this.#octo.rest.pulls.createReview({
			owner,
			repo,
			pull_number: number,
			commit_id: args.commitId,
			event: "APPROVE",
			body: args.body,
		});
		return { id: Number(data.id) };
	}

	async dismissReview(owner: string, repo: string, number: number, reviewId: number, message: string) {
		await this.#octo.rest.pulls.dismissReview({ owner, repo, pull_number: number, review_id: reviewId, message });
	}

	async replyToComment(owner: string, repo: string, number: number, commentId: number, body: string) {
		const { data } = await this.#octo.rest.pulls.createReplyForReviewComment({
			owner,
			repo,
			pull_number: number,
			comment_id: commentId,
			body,
		});
		return { id: Number(data.id) };
	}

	async listIssueComments(owner: string, repo: string, number: number) {
		const all = await this.#octo.paginate(this.#octo.rest.issues.listComments, {
			owner,
			repo,
			issue_number: number,
			per_page: 100,
		});
		return all.map((c) => ({ id: Number(c.id), body: c.body ?? "", user: c.user?.login ?? "" }));
	}

	async createIssueComment(owner: string, repo: string, number: number, body: string) {
		const { data } = await this.#octo.rest.issues.createComment({ owner, repo, issue_number: number, body });
		return { id: Number(data.id) };
	}

	async updateIssueComment(owner: string, repo: string, id: number, body: string) {
		await this.#octo.rest.issues.updateComment({ owner, repo, comment_id: id, body });
	}

	async addReaction(
		owner: string,
		repo: string,
		commentId: number,
		content: "+1" | "-1" | "eyes" | "rocket" | "confused",
		kind: "issue" | "review",
	) {
		if (kind === "issue")
			await this.#octo.rest.reactions.createForIssueComment({ owner, repo, comment_id: commentId, content });
		else
			await this.#octo.rest.reactions.createForPullRequestReviewComment({
				owner,
				repo,
				comment_id: commentId,
				content,
			});
	}

	async reviewThreads(owner: string, repo: string, number: number): Promise<Thread[]> {
		type Comment = { fullDatabaseId: string | null; body: string; author: { login: string } | null };
		type Node = {
			id: string;
			isResolved: boolean;
			resolvedBy?: { login: string } | null;
			comments: { totalCount: number; nodes: Comment[] };
		};
		const res = await this.#octo.graphql.paginate<{
			repository: { pullRequest: { reviewThreads: { nodes: Node[] } } };
		}>(
			`query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){
			  repository(owner:$owner,name:$repo){ pullRequest(number:$pr){
			    reviewThreads(first:50, after:$cursor){
			      nodes{ id isResolved resolvedBy{ login } comments(first:100){ totalCount nodes{ fullDatabaseId body author{ login } } } }
			      pageInfo{ hasNextPage endCursor } } } } }`,
			{ owner, repo, pr: number },
		);
		const threads: Thread[] = [];
		for (const t of res.repository.pullRequest.reviewThreads.nodes) {
			const first = t.comments.nodes[0];
			if (!first?.fullDatabaseId) continue; // unmatchable: never guess an id
			let replies = t.comments.nodes.slice(1).map((c) => ({ author: c.author?.login ?? "", body: c.body }));
			if (t.comments.totalCount > t.comments.nodes.length) {
				// long thread: the REST list has every reply (in_reply_to = the root)
				const all = await this.listReviewComments(owner, repo, number);
				const root = Number(first.fullDatabaseId);
				replies = all.filter((c) => c.inReplyTo === root).map((c) => ({ author: c.user, body: c.body }));
			}
			threads.push({
				id: t.id,
				isResolved: t.isResolved,
				resolvedBy: t.resolvedBy?.login ?? null,
				firstCommentId: Number(first.fullDatabaseId),
				firstBody: first.body,
				replies,
			});
		}
		return threads;
	}

	async resolveThread(threadId: string): Promise<boolean> {
		const r = await this.#octo.graphql<{ resolveReviewThread: { thread: { isResolved: boolean } } }>(
			"mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ isResolved } } }",
			{ id: threadId },
		);
		return r.resolveReviewThread.thread.isResolved;
	}

	async createCheckRun(
		owner: string,
		repo: string,
		a: {
			headSha: string;
			externalId: string;
			name: string;
			status: "queued" | "in_progress" | "completed";
			conclusion?: CheckConclusion;
			title: string;
			summary: string;
			text?: string;
		},
	) {
		const { data } = await this.#octo.rest.checks.create({
			owner,
			repo,
			name: a.name,
			head_sha: a.headSha,
			external_id: a.externalId,
			status: a.status,
			...(a.conclusion ? { conclusion: a.conclusion } : {}),
			output: { title: a.title, summary: a.summary, ...(a.text ? { text: a.text } : {}) },
		});
		return { id: Number(data.id) };
	}

	async updateCheckRun(
		owner: string,
		repo: string,
		id: number,
		a: {
			status: "in_progress" | "completed";
			conclusion?: CheckConclusion;
			title: string;
			summary: string;
			text?: string;
		},
	) {
		await this.#octo.rest.checks.update({
			owner,
			repo,
			check_run_id: id,
			status: a.status,
			...(a.conclusion ? { conclusion: a.conclusion } : {}),
			output: { title: a.title, summary: a.summary, ...(a.text ? { text: a.text } : {}) },
		});
	}

	async findCheckRun(owner: string, repo: string, headSha: string, externalId: string, name: string) {
		// all pages, every run (not just the latest), and only our App's runs
		const runs = await this.#octo.paginate(this.#octo.rest.checks.listForRef, {
			owner,
			repo,
			ref: headSha,
			check_name: name,
			filter: "all",
			per_page: 100,
		});
		const appId = this.#appId;
		const run = runs.find((c) => c.external_id === externalId && (appId === undefined || c.app?.id === appId));
		return run ? { id: Number(run.id), status: run.status } : undefined;
	}
}

/** Structural subset shared by Octokit `pulls.get` and `pulls.list` items. */
export type OctokitPullLike = {
	readonly number: number;
	readonly state: string;
	readonly merged_at?: string | null;
	readonly merge_commit_sha?: string | null;
	readonly draft?: boolean;
	readonly head: { readonly sha: string; readonly ref: string; readonly repo?: { readonly full_name: string } | null };
	readonly base: {
		readonly sha: string;
		readonly ref: string;
		readonly repo: { readonly clone_url: string; readonly default_branch?: string; readonly full_name?: string };
	};
	readonly user?: { readonly login?: string; readonly type?: string } | null;
	readonly title?: string | null;
	readonly body?: string | null;
	readonly labels?: readonly { readonly name?: string }[];
};

export function toPull(p: OctokitPullLike): PullInfo {
	return {
		number: p.number,
		state: p.state === "closed" ? "closed" : "open",
		merged: Boolean(p.merged_at),
		...(p.merge_commit_sha ? { mergeSha: p.merge_commit_sha } : {}),
		draft: Boolean(p.draft),
		headSha: p.head.sha,
		headRef: p.head.ref,
		baseSha: p.base.sha,
		baseRef: p.base.ref,
		author: p.user?.login ?? "",
		authorType: p.user?.type ?? "User",
		title: p.title ?? "",
		body: p.body ?? "",
		cloneUrl: p.base.repo.clone_url,
		...(p.base.repo.default_branch ? { defaultBranch: p.base.repo.default_branch } : {}),
		...(p.labels
			? {
					labels: p.labels.map((l) => l.name).filter((n): n is string => typeof n === "string"),
				}
			: {}),
		// a deleted head repository (`head.repo: null`) counts as a fork: its origin can't be shown to be the base repo
		...(p.base.repo.full_name !== undefined && p.head.repo !== undefined
			? { fork: p.head.repo === null || p.head.repo.full_name !== p.base.repo.full_name }
			: {}),
	};
}
