import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FORCE_LABEL, isBotUser, normalize, parseCommand } from "../src/github/events.ts";

describe("github/events", () => {
	const opts = { mention: "@bumblebee", botLogin: "bumblebee[bot]" };
	const basePr = {
		installation: { id: 7 },
		repository: { full_name: "acme/api" },
		pull_request: {
			number: 12,
			head: { sha: "head123" },
			base: { sha: "base123", ref: "main" },
			user: { login: "alice", type: "User" },
			draft: false,
			merged: false,
			title: "Fix thing",
			body: null,
		},
	};

	it("normalizes pull_request events with nullable body/user and force label", () => {
		const opened = normalize("pull_request", { ...basePr, action: "opened" }, opts);
		assert.equal(opened.type, "pr");
		if (opened.type === "pr") {
			assert.equal(opened.action, "opened");
			assert.equal(opened.snap.pr, "acme/api#12");
			assert.equal(opened.snap.body, "");
			assert.equal(opened.snap.authorIsBot, false);
		}

		const ghost = normalize(
			"pull_request",
			{ ...basePr, action: "synchronize", pull_request: { ...basePr.pull_request, user: null } },
			opts,
		);
		assert.equal(ghost.type, "pr");
		if (ghost.type === "pr") assert.equal(ghost.snap.author, "");

		const labeled = normalize(
			"pull_request",
			{ ...basePr, action: "labeled", label: { name: FORCE_LABEL }, sender: { login: "lead", type: "User" } },
			opts,
		);
		assert.deepEqual(labeled, {
			type: "force_label",
			installationId: 7,
			pr: "acme/api#12",
			on: true,
			by: "lead",
		});
	});

	it("rejects malformed webhook payloads via Zod validation", () => {
		assert.throws(() => normalize("pull_request", { action: "opened", installation: { id: 7 } }, opts));
		assert.throws(() =>
			normalize("pull_request", { ...basePr, action: "opened", repository: { full_name: "not-a-repo" } }, opts),
		);
	});

	it("normalizes issue_comment, review comments, and check_run rerequested", () => {
		const cmd = normalize(
			"issue_comment",
			{
				action: "created",
				installation: { id: 7 },
				repository: { full_name: "acme/api" },
				issue: { number: 12, pull_request: {} },
				comment: { id: 55, body: "@bumblebee review --force", user: { login: "lead", type: "User" } },
			},
			opts,
		);
		assert.equal(cmd.type, "comment");
		if (cmd.type === "comment") {
			assert.deepEqual(cmd.command, { kind: "review", full: true, force: true });
			assert.equal(cmd.source, "issue");
		}

		const reply = normalize(
			"pull_request_review_comment",
			{
				action: "created",
				installation: { id: 7 },
				repository: { full_name: "acme/api" },
				pull_request: { number: 12 },
				comment: { id: 90, in_reply_to_id: 80, body: "Why is this wrong?", user: { login: "dev", type: "User" } },
			},
			opts,
		);
		assert.equal(reply.type, "thread_reply");
		if (reply.type === "thread_reply") assert.equal(reply.inReplyTo, 80);

		const rereq = normalize(
			"check_run",
			{
				action: "rerequested",
				installation: { id: 7 },
				repository: { full_name: "acme/api" },
				check_run: { head_sha: "abc", external_id: "acme/api#12:1.2", pull_requests: [] },
			},
			opts,
		);
		assert.deepEqual(rereq, { type: "rerequested", installationId: 7, pr: "acme/api#12", headSha: "abc" });
	});

	it("identifies bots and ignores quoted/code-fenced mentions", () => {
		assert.equal(isBotUser({ login: "dependabot[bot]", type: "Bot" }), true);
		assert.equal(isBotUser({ login: "renovate", type: "User" }), true);
		assert.equal(isBotUser({ login: "renovate-fan", type: "User" }), false);
		assert.equal(isBotUser(null), false);

		assert.equal(parseCommand("```\n@bumblebee review\n```", "@bumblebee"), undefined);
		assert.equal(parseCommand("> @bumblebee review", "@bumblebee"), undefined);
		assert.deepEqual(parseCommand("@bumblebee waive abcdef0123456789 false positive", "@bumblebee"), {
			kind: "waive",
			fp: "abcdef0123456789",
			reason: "false positive",
		});
		assert.deepEqual(parseCommand("@bumblebee atlas", "@bumblebee"), { kind: "atlas", feature: "" });
		assert.deepEqual(parseCommand("@bumblebee atlas checkout-flow", "@bumblebee"), {
			kind: "atlas",
			feature: "checkout-flow",
		});
	});

	it("normalizes closed mergeSha/defaultBranch/cloneUrl and push_default only on default branch", () => {
		const closed = normalize(
			"pull_request",
			{
				...basePr,
				action: "closed",
				repository: {
					full_name: "acme/api",
					default_branch: "main",
					clone_url: "https://github.com/acme/api.git",
				},
				pull_request: {
					...basePr.pull_request,
					merged: true,
					merge_commit_sha: "merge-sha-9",
				},
			},
			opts,
		);
		assert.equal(closed.type, "closed");
		if (closed.type === "closed") {
			assert.equal(closed.merged, true);
			assert.equal(closed.mergeSha, "merge-sha-9");
			assert.equal(closed.defaultBranch, "main");
			assert.equal(closed.cloneUrl, "https://github.com/acme/api.git");
		}

		const pushMain = normalize(
			"push",
			{
				ref: "refs/heads/main",
				before: "sha-before",
				after: "sha-after",
				deleted: false,
				installation: { id: 7 },
				repository: {
					full_name: "acme/api",
					default_branch: "main",
					clone_url: "https://github.com/acme/api.git",
				},
			},
			opts,
		);
		assert.deepEqual(pushMain, {
			type: "push_default",
			installationId: 7,
			repo: "acme/api",
			defaultBranch: "main",
			cloneUrl: "https://github.com/acme/api.git",
			beforeSha: "sha-before",
			afterSha: "sha-after",
		});

		const pushFeat = normalize(
			"push",
			{
				ref: "refs/heads/feat/x",
				before: "sha-before",
				after: "sha-feat",
				deleted: false,
				installation: { id: 7 },
				repository: { full_name: "acme/api", default_branch: "main" },
			},
			opts,
		);
		assert.equal(pushFeat.type, "ignore");

		const pushDeleted = normalize(
			"push",
			{
				ref: "refs/heads/main",
				before: "sha-before",
				after: "0000000000000000000000000000000000000000",
				deleted: true,
				installation: { id: 7 },
				repository: { full_name: "acme/api", default_branch: "main" },
			},
			opts,
		);
		assert.equal(pushDeleted.type, "ignore");
	});
});
