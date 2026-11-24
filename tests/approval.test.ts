import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { LedgerEntry, Outbox } from "../src/durable/docs.ts";
import type { GitHubPort, PullInfo, ReviewInfo } from "../src/github/client.ts";
import { toPull } from "../src/github/client.ts";
import { Publisher, withdrawApprovals } from "../src/github/outbox.ts";
import { approversAtHead, codeownersSatisfied, decideApproval } from "../src/review/approval.ts";
import { parseCodeowners } from "../src/review/codeowners.ts";
import { deterministicHumanReview, type HumanReviewTrigger, scoreConfidence } from "../src/review/confidence.ts";
import { computeGate, type GateResult } from "../src/review/gate.ts";
import { touchedPathsOf } from "../src/review/pipeline.ts";

const HEAD = "head1";
const fullCov: { full: boolean; reasons: string[] } = { full: true, reasons: [] };
const passGate = computeGate([], {});

const medium: LedgerEntry = {
	fp: "m1",
	origin: "ai:ocr",
	rule: "correctness",
	path: "src/a.ts",
	startLine: 1,
	endLine: 2,
	side: "RIGHT",
	severity: "medium",
	title: "Medium",
	deterministic: false,
	blocking: false,
	status: "open",
	firstSeenSha: HEAD,
	lastSeenSha: HEAD,
	commentId: 1,
	threadId: "T1",
	inSummary: false,
	waiver: null,
	suppressedBy: null,
	verify: "confirmed",
	disposition: "fix",
};

const score = (entries: LedgerEntry[] = [], coverage = fullCov, gate: GateResult = passGate) =>
	scoreConfidence({ headSha: HEAD, gate, entries, threadByComment: new Map(), writerLogins: new Set(), coverage });

const base = (over: Partial<Parameters<typeof decideApproval>[0]> = {}) =>
	decideApproval({
		enabled: true,
		gate: passGate,
		confidence: score(),
		humanTriggers: [],
		unreviewedPaths: [],
		failedChecks: [],
		configErrors: [],
		reviewerWriters: new Set(["carol", "alice"]),
		pull: { state: "open", draft: false, fork: false, headSha: HEAD, author: "alice" },
		headSha: HEAD,
		authorIsBot: false,
		authorCanWrite: true,
		botLogin: "bumblebee[bot]",
		reviews: [],
		...over,
	});

const reasons = (d: ReturnType<typeof decideApproval>) => (d.approve ? [] : d.reasons);

describe("auto-approval decision", () => {
	it("approves a clean 5/5 same-repo PR by a writer", () => {
		assert.deepEqual(base(), { approve: true });
	});

	it("is off unless the repo opts in", () => {
		assert.deepEqual(reasons(base({ enabled: false })), ["auto-approval is off for this repo"]);
	});

	it("refuses anything below 5/5, a non-success gate, or partial coverage", () => {
		assert.match(reasons(base({ confidence: score([medium]) })).join(), /merge confidence is 4\/5/);
		const neutral = { ...passGate, conclusion: "neutral" as const };
		assert.match(
			reasons(base({ gate: neutral, confidence: score([], fullCov, neutral) })).join(),
			/merge gate is neutral/,
		);
		const partial = score([], { full: false, reasons: ["x"] });
		assert.match(reasons(base({ confidence: partial })).join(), /coverage is incomplete/);
	});

	it("refuses when changed files skipped AI review (generated, lock, excluded)", () => {
		assert.match(reasons(base({ unreviewedPaths: ["vendor/x.js"] })).join(), /1 changed file\(s\) not AI-reviewed/);
	});

	it("refuses failed focused checks, broken base config, outstanding change requests, and Bot-type authors", () => {
		assert.match(reasons(base({ failedChecks: ["sql: ast-grep timed out"] })).join(), /1 focused check/);
		assert.match(reasons(base({ configErrors: ["x"] })).join(), /config has errors/);
		const objection: ReviewInfo = { id: 1, body: "", user: "dave", state: "CHANGES_REQUESTED", commitId: "old" };
		assert.match(reasons(base({ reviews: [objection] })).join(), /1 reviewer\(s\) requested changes/);
		const later: ReviewInfo = { ...objection, id: 2, state: "APPROVED", commitId: HEAD };
		assert.equal(base({ reviews: [objection, later] }).approve, true, "a later approval replaces the request");
		const pull = { state: "open" as const, draft: false, fork: false, headSha: HEAD, author: "renovate" };
		assert.match(reasons(base({ pull: { ...pull, authorType: "Bot" } })).join(), /bot/);
	});

	it("refuses forks, unknown origin, drafts, closed PRs, moved heads, bots, and authors without write", () => {
		const pull = { state: "open" as const, draft: false, fork: false, headSha: HEAD, author: "alice" };
		assert.match(reasons(base({ pull: { ...pull, fork: true } })).join(), /fork/);
		const { fork: _f, ...unknownOrigin } = pull;
		assert.match(reasons(base({ pull: unknownOrigin })).join(), /origin unknown/);
		assert.match(reasons(base({ pull: { ...pull, draft: true } })).join(), /draft/);
		assert.match(reasons(base({ pull: { ...pull, state: "closed" } })).join(), /not open/);
		assert.match(reasons(base({ pull: { ...pull, headSha: "head2" } })).join(), /head moved/);
		assert.match(reasons(base({ authorIsBot: true })).join(), /bot/);
		assert.match(reasons(base({ pull: { ...pull, author: "bumblebee[bot]" } })).join(), /bot/);
		assert.match(reasons(base({ authorCanWrite: false })).join(), /write access/);
	});

	it("refuses policy and sensitive paths, even when the description hides human-review triggers", () => {
		const triggers = deterministicHumanReview({
			changedPaths: [".github/workflows/ci.yml", "src/auth/login.ts"],
			coverage: fullCov,
			humanPaths: ["**/auth/**"],
			respectCodeowners: true,
			codeownerRules: [],
		});
		const r = reasons(base({ humanTriggers: triggers }));
		assert.equal(r.length, 2);
		assert.ok(r.every((x) => x.startsWith("needs human review")));
	});

	it("lets a CODEOWNERS trigger through once an individual owner approved the head commit", () => {
		const triggers = deterministicHumanReview({
			changedPaths: ["src/billing/charge.ts"],
			coverage: fullCov,
			humanPaths: [],
			respectCodeowners: true,
			codeownerRules: parseCodeowners("src/billing/** @carol @org/payments\n"),
		});
		assert.deepEqual(triggers[0]?.owners, ["@carol", "@org/payments"]);
		assert.match(reasons(base({ humanTriggers: triggers })).join(), /have not approved this commit/);

		const approvedHead: ReviewInfo = { id: 1, body: "", user: "Carol", state: "APPROVED", commitId: HEAD };
		assert.deepEqual(base({ humanTriggers: triggers, reviews: [approvedHead] }), { approve: true });

		// an approval of an older commit, or one later replaced by "changes requested", doesn't count
		const stale = { ...approvedHead, commitId: "old" };
		assert.equal(base({ humanTriggers: triggers, reviews: [stale] }).approve, false);
		const changes: ReviewInfo = { id: 2, body: "", user: "carol", state: "CHANGES_REQUESTED", commitId: HEAD };
		assert.equal(base({ humanTriggers: triggers, reviews: [approvedHead, changes] }).approve, false);
		// a code owner without write access doesn't count
		assert.equal(base({ humanTriggers: triggers, reviews: [approvedHead], reviewerWriters: new Set() }).approve, false);
		// a later plain comment does not replace the approval
		const comment: ReviewInfo = { id: 3, body: "", user: "carol", state: "COMMENTED", commitId: HEAD };
		assert.equal(base({ humanTriggers: triggers, reviews: [approvedHead, comment] }).approve, true);
	});

	it("never counts team or email owners, or the PR author, as a code-owner approval", () => {
		const approvers = approversAtHead([{ id: 1, body: "", user: "alice", state: "APPROVED", commitId: HEAD }], HEAD);
		assert.equal(codeownersSatisfied(["@org/payments", "a@b.c"], approvers, "bob"), false);
		assert.equal(codeownersSatisfied(["@alice"], approvers, "alice"), false);
		assert.equal(codeownersSatisfied(["@alice"], approvers, "bob"), true);
		const trigger: HumanReviewTrigger = { kind: "codeowners", label: "Code owners", paths: ["x"] };
		assert.equal(base({ humanTriggers: [trigger] }).approve, false, "a trigger without owners fails closed");
	});
});

describe("toPull fork detection", () => {
	const raw = {
		number: 1,
		state: "open",
		head: { sha: "h", ref: "f", repo: { full_name: "acme/api" } as { full_name: string } | null },
		base: { sha: "b", ref: "main", repo: { clone_url: "u", full_name: "acme/api" } },
	};
	it("flags forks and deleted head repos, and leaves origin unknown when not reported", () => {
		assert.equal(toPull(raw).fork, false);
		assert.equal(toPull({ ...raw, head: { ...raw.head, repo: { full_name: "mallory/api" } } }).fork, true);
		assert.equal(toPull({ ...raw, head: { ...raw.head, repo: null } }).fork, true);
		assert.equal(toPull({ ...raw, head: { sha: "h", ref: "f" } }).fork, undefined);
	});
});

describe("Publisher.syncApproval", () => {
	type Opts = {
		live?: Partial<PullInfo>;
		/** live PR after the approval call (simulates a push racing it) */
		liveAfterApprove?: Partial<PullInfo>;
		dismissStatus?: number;
		botLogin?: string;
		outbox?: Record<string, Outbox>;
	};
	const make = (reviews: ReviewInfo[], o: Opts = {}) => {
		const outboxByKey: Record<string, Outbox> = o.outbox ?? {};
		const calls = { approve: [] as string[], dismiss: [] as number[] };
		let live: PullInfo = {
			number: 1,
			state: "open",
			merged: false,
			draft: false,
			headSha: HEAD,
			headRef: "feat",
			baseSha: "base0",
			baseRef: "main",
			author: "alice",
			authorType: "User",
			title: "Demo",
			body: "",
			cloneUrl: "/tmp/nope",
			fork: false,
			...o.live,
		};
		const gh = {
			pull: async () => live,
			listReviews: async () => reviews,
			approvePull: async (_o: string, _r: string, _n: number, a: { commitId: string; body: string }) => {
				calls.approve.push(a.commitId);
				reviews.push({ id: 99, body: a.body, user: "bumblebee[bot]", state: "APPROVED", commitId: a.commitId });
				if (o.liveAfterApprove) live = { ...live, ...o.liveAfterApprove };
				return { id: 99 };
			},
			dismissReview: async (_o: string, _r: string, _n: number, id: number) => {
				calls.dismiss.push(id);
				if (o.dismissStatus) throw Object.assign(new Error("nope"), { status: o.dismissStatus });
				const r = reviews.find((x) => x.id === id);
				if (r) r.state = "DISMISSED";
			},
		} as unknown as GitHubPort;
		const commit = async <T>(change: (tx: Tx) => T | Promise<T>) =>
			await change({
				doc: async (_d: unknown, key: string) => (outboxByKey[key] ??= { intents: {} }),
			} as unknown as Tx);
		const pub = new Publisher({
			gh,
			owner: "acme",
			repo: "api",
			number: 1,
			runKey: "acme/api#1:1",
			runId: "1.1",
			commit,
			snapshot: async (key) => outboxByKey[key],
			context: ctx,
			botLogin: o.botLogin ?? "bumblebee[bot]",
		});
		return { pub, calls, reviews };
	};
	const bot = (id: number, commitId: string, state: ReviewInfo["state"] = "APPROVED", body = ""): ReviewInfo => ({
		id,
		body,
		user: "bumblebee[bot]",
		state,
		commitId,
	});

	it("approves the head once, and is a no-op when that head is already approved", async () => {
		const { pub, calls } = make([]);
		assert.equal((await pub.syncApproval(true, HEAD, "ok")).action, "approved");
		assert.deepEqual(calls.approve, [HEAD]);
		const again = make([bot(5, HEAD)]);
		assert.equal((await again.pub.syncApproval(true, HEAD, "ok")).action, "already_approved");
		assert.deepEqual(again.calls.approve, []);
	});

	it("does not approve when the live head moved, the PR became a draft, or the base was retargeted", async () => {
		for (const live of [{ headSha: "head2" }, { draft: true }, { baseRef: "release" }]) {
			const m = make([], { live });
			assert.equal((await m.pub.syncApproval(true, HEAD, "ok", { expectedBaseRef: "main" })).action, "head_moved");
			assert.deepEqual(m.calls.approve, []);
		}
	});

	it("dismisses its own approval when a push races the approval call", async () => {
		const m = make([], { liveAfterApprove: { headSha: "head2" } });
		assert.deepEqual(await m.pub.syncApproval(true, HEAD, "ok"), { action: "head_moved", dismissed: 1 });
		assert.deepEqual(m.calls.approve, [HEAD]);
		assert.deepEqual(m.calls.dismiss, [99]);
	});

	it("after a crash, never re-posts an approval this run already posted, even one a maintainer dismissed", async () => {
		const outbox: Record<string, Outbox> = {
			"acme/api#1:1@1.1": { intents: { [`approval.approve.${HEAD}`]: { state: "pending", result: null, at: 0 } } },
		};
		const m = make([bot(5, HEAD, "DISMISSED", "Auto-approved\n<!-- bb:run=1.1 -->")], { outbox });
		assert.equal((await m.pub.syncApproval(true, HEAD, "ok")).action, "approved");
		assert.deepEqual(m.calls.approve, []);
	});

	it("withdraws only Bumblebee's own standing approvals, matching its login case-insensitively", async () => {
		const m = make(
			[
				bot(1, "old"),
				bot(2, "older", "DISMISSED"),
				{ id: 3, body: "", user: "carol", state: "APPROVED", commitId: HEAD },
			],
			{ botLogin: "Bumblebee[bot]" },
		);
		assert.deepEqual(await m.pub.syncApproval(false, HEAD, "dropped"), { action: "dismissed", dismissed: 1 });
		assert.deepEqual(m.calls.dismiss, [1]);
		const none = make([]);
		assert.equal((await none.pub.syncApproval(false, HEAD, "x")).action, "none");
	});

	it("onlyStale keeps an approval of the current head", async () => {
		const m = make([bot(1, "old"), bot(2, HEAD)]);
		assert.deepEqual(await m.pub.syncApproval(false, HEAD, "new commits", { onlyStale: true }), {
			action: "dismissed",
			dismissed: 1,
		});
		assert.deepEqual(m.calls.dismiss, [1]);
	});

	it("treats a dismissal 422 as done only if the approval is really gone", async () => {
		const m = make([bot(1, "old")], { dismissStatus: 422 });
		await assert.rejects(m.pub.syncApproval(false, HEAD, "x"));
		const listing = [bot(1, "old")];
		let calls = 0;
		const gh = {
			listReviews: async () => (calls++ === 0 ? listing : [bot(1, "old", "DISMISSED")]),
			dismissReview: async () => {
				throw Object.assign(new Error("already"), { status: 422 });
			},
		} as unknown as GitHubPort;
		assert.equal(await withdrawApprovals(gh, "acme", "api", 1, { botLogin: "bumblebee[bot]", message: "x" }), 0);
	});
});

describe("touchedPathsOf", () => {
	it("includes the old path of a rename", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-touched-"));
		try {
			const git = (...args: string[]) =>
				execFileSync("git", ["-C", dir, ...args], {
					encoding: "utf8",
					env: {
						...process.env,
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_AUTHOR_NAME: "t",
						GIT_AUTHOR_EMAIL: "t@t",
						GIT_COMMITTER_NAME: "t",
						GIT_COMMITTER_EMAIL: "t@t",
					},
				}).trim();
			execFileSync("git", ["init", "-q", "-b", "main", dir]);
			mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
			writeFileSync(join(dir, ".github", "workflows", "security.yml"), "name: security\non: push\njobs: {}\n");
			git("add", ".");
			git("commit", "-qm", "init");
			const from = git("rev-parse", "HEAD");
			mkdirSync(join(dir, "docs"));
			git("mv", ".github/workflows/security.yml", "docs/old-security.yml");
			git("commit", "-qm", "move");
			const to = git("rev-parse", "HEAD");
			assert.deepEqual((await touchedPathsOf(dir, from, to)).toSorted(), [
				".github/workflows/security.yml",
				"docs/old-security.yml",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
