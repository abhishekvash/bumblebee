import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type Harness, MemoryStorage, type Tx } from "@earendil-works/pi-durable";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { type PendingReview, PrStateDoc, SlotsDoc, StageCarryDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { route } from "../src/durable/router.ts";
import { ReviewRequeueTask } from "../src/durable/tasks/review.ts";
import {
	clockTime,
	decideUnavailable,
	MAX_MODEL_RETRIES,
	retryFloorMs,
	unavailableNote,
} from "../src/durable/unavailable.ts";
import { Workspace } from "../src/git/workspace.ts";
import type { GitHubPort, PullInfo } from "../src/github/client.ts";
import { defaultHarnessesConfig, poolCapsFromConfig } from "../src/harnesses/config.ts";
import { HarnessRunner } from "../src/harnesses/runner.ts";
import { Admission, RetryLater } from "../src/models/admission.ts";
import { setServices } from "../src/runtime.ts";

describe("model unavailable: the decision and its words", () => {
	it("words a reset time, a guessed one, and gives up after the retry budget", () => {
		const at = Date.UTC(2026, 10, 24, 14, 30);
		const now = Date.UTC(2026, 10, 24, 9, 0);
		const e = new RetryLater(at, "cooling", { model: "claude-code/claude-opus-5-5" });
		assert.equal(clockTime(at, { now }), "14:30 UTC");
		assert.equal(clockTime(at, { now: Date.UTC(2026, 10, 23) }), "2026-11-24 14:30 UTC");
		assert.equal(unavailableNote(e, { now }), "claude-code/claude-opus-5-5 is unavailable until 14:30 UTC");
		const guess = new RetryLater(at, "quota", { model: "ocr/gpt-6.2-sol", estimated: true });
		assert.match(unavailableNote(guess, { now }), /hit its usage limit; retrying after ~14:30 UTC/);
		assert.equal(decideUnavailable(e, { policy: "fail", retries: 0 }).kind, "fail");
		assert.equal(decideUnavailable(e, { policy: "wait", retries: 2 }).kind, "wait");
		assert.equal(decideUnavailable(e, { policy: "fail", retries: MAX_MODEL_RETRIES }).kind, "give_up");
		assert.equal(decideUnavailable(e, { policy: "wait", retries: MAX_MODEL_RETRIES }).kind, "give_up");
		// later retries back off past a short cooldown, so the budget lasts hours, not minutes
		const soon = new RetryLater(now + 5 * 60_000, "cooling");
		const third = decideUnavailable(soon, { policy: "fail", retries: 3, now });
		assert.ok(third.kind === "fail" && third.retryAt >= now + 40 * 60_000, JSON.stringify(third));
		const firstStop = decideUnavailable(soon, { policy: "fail", retries: 0, now });
		assert.ok(
			firstStop.kind === "fail" && firstStop.retryAt === now + 5 * 60_000 + 5_000,
			"the first stop trusts the reset",
		);
		const spans = Array.from({ length: MAX_MODEL_RETRIES }, (_, n) => retryFloorMs(n)).reduce((a, b) => a + b, 0);
		assert.ok(spans >= 4 * 3600_000, `retries span ${spans / 3600_000}h`);
	});
});

/**
 * A PR review whose models are unavailable: OCR reports its usage limit (stub binary) and admission says the Opus
 * roles are cooling down for an hour. The review must not sleep holding its slot behind a "Reviewing…" check: it
 * fails the check saying why, frees the slot, keeps finished stage-1 results, and queues its own re-review.
 */
describe("ReviewTask stops for an unavailable model and requeues itself", () => {
	it(
		"fails visibly, frees the slot, carries stages, requeues, and gives up after the budget",
		{ timeout: 60_000 },
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-ratelimit-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
			const stub = (name: string, body: string) => {
				writeFileSync(join(toolsDir, name), `#!/bin/sh\n${body}\n`);
				chmodSync(join(toolsDir, name), 0o755);
			};
			stub(
				"betterleaks",
				'while [ "$#" -gt 0 ]; do\n  if [ "$1" = "--report-path" ]; then printf "[]" > "$2"; break; fi\n  shift\ndone\nexit 0',
			);
			// every OCR call (session list, preview, review) fails; the review run says it hit its usage limit
			stub("ocr", 'echo "Error: usage limit reached for this model" >&2\nexit 1');
			const git = (...args: string[]) =>
				execFileSync("git", ["-C", repoDir, ...args], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					env: {
						...process.env,
						GIT_AUTHOR_NAME: "Test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "Test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
				}).trim();
			execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
			mkdirSync(join(repoDir, ".bumblebee"), { recursive: true });
			// design review needs a classifier and embeddings: off, so only OCR and the hunter touch models
			writeFileSync(join(repoDir, ".bumblebee", "config.yml"), "checks: { design: false }\n");
			writeFileSync(join(repoDir, "README.md"), "# demo\n");
			git("add", ".");
			git("commit", "-m", "init");
			const baseSha = git("rev-parse", "HEAD");
			git("checkout", "-b", "feat");
			mkdirSync(join(repoDir, "src"), { recursive: true });
			writeFileSync(join(repoDir, "src", "sum.ts"), "export const sum = (a: number, b: number) => a + b;\n");
			git("add", ".");
			git("commit", "-m", "add sum");
			const headSha = git("rev-parse", "HEAD");
			git("update-ref", "refs/pull/1/head", headSha);
			git("checkout", "main");

			const checks: { title?: string; summary?: string; conclusion?: string }[] = [];
			let nextId = 100;
			const pull: PullInfo = {
				number: 1,
				state: "open",
				merged: false,
				draft: false,
				headSha,
				headRef: "feat",
				baseSha,
				baseRef: "main",
				author: "alice",
				authorType: "User",
				title: "Add sum",
				body: "",
				cloneUrl: repoDir,
				defaultBranch: "main",
			};
			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => pull,
				listOpenPulls: async () => [pull],
				permission: async () => "write",
				createReview: async () => ({ id: nextId++ }),
				listReviewComments: async () => [],
				listReviews: async () => [],
				replyToComment: async () => ({ id: nextId++ }),
				listIssueComments: async () => [],
				createIssueComment: async () => ({ id: nextId++ }),
				updateIssueComment: async () => undefined,
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async (_o, _r, a) => {
					checks.push(a);
					return { id: nextId++ };
				},
				updateCheckRun: async (_o, _r, _id, a) => {
					checks.push(a);
				},
				findCheckRun: async () => undefined,
			};
			// every quota pool is cooling down for an hour (longer than the in-process wait)
			const until = Date.now() + 3600_000;
			const harnessesConfig = defaultHarnessesConfig();
			const admission = new Admission({ caps: poolCapsFromConfig(harnessesConfig) });
			admission.report("antigravity", { ok: false, message: "429 rate limit", resetAt: until });
			admission.report("claude", { ok: false, message: "429 rate limit", resetAt: until });
			const harnesses = new HarnessRunner(harnessesConfig, admission);

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0", BB_TOOLS_DIR: toolsDir });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			setServices({
				config,
				log: pino({ level: "silent" }),
				models: createModels(),
				harnesses,
				admission,
				workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
				scanners: {
					toolsDir,
					osvDbDir: join(dataDir, "osv-db"),
					osvMaxDbAgeMs: 48 * 3600_000,
					opengrepRules: [],
					extra: [],
				},
				github: () => gh,
				botLogin: "bumblebee[bot]",
				settings,
			});
			const h = await openHarness(new MemoryStorage(), createModels());
			after(async () => {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			});
			h.resume();

			const PR = "acme/demo#1" as const;
			await route(
				h,
				"rl-open-1",
				{
					type: "pr",
					action: "opened",
					snap: {
						installationId: 7,
						pr: PR,
						owner: "acme",
						repo: "demo",
						number: 1,
						headSha,
						baseSha,
						baseRef: "main",
						author: "alice",
						authorIsBot: false,
						draft: false,
						title: "Add sum",
						body: "",
					},
				},
				settings,
				ctx,
			);
			const first = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
			assert.ok(first, "review should start");
			const settled = await h.waitForTask(first, ctx);
			assert.equal(settled.state.outcome?.status, "failed");

			// the check says which model and when it comes back, and fails closed
			const paused = checks.at(-1);
			assert.equal(paused?.conclusion, "failure");
			assert.equal(paused?.title, "Bumblebee paused: a model is unavailable");
			assert.match(paused?.summary ?? "", /is unavailable until/);
			assert.match(paused?.summary ?? "", /retry 1 of 6/);

			// the slot is free and nothing is pending: the re-review is the requeue task's job
			const st = await h.snapshot(PrStateDoc, PR, ctx);
			assert.equal(st?.active, null);
			assert.equal(st?.pending, null);
			assert.equal(Object.keys((await h.snapshot(SlotsDoc, ctx))?.held ?? {}).length, 0);
			const requeues = (await h.inspect(ctx)).tasks.filter((t) => t.record.kind === "bb.review.requeue");
			assert.equal(requeues.length, 1, "one re-review is scheduled");

			// finished stage-1 work is kept for it (OCR and the hunter didn't finish, so they aren't)
			const carry = await h.snapshot(StageCarryDoc, PR, ctx);
			assert.equal(carry?.headSha, headSha);
			assert.deepEqual(Object.keys(carry?.stages ?? {}).sort(), ["checks", "design"]);

			// the stopped review's re-review is the PR's scheduled one
			assert.equal((await h.snapshot(PrStateDoc, PR, ctx))?.requeue?.token, String(first));

			/** Fire a due re-review now; `schedule` also makes it the PR's scheduled one (as stopForModel does). */
			const requeue = async (
				pending: PendingReview,
				o: { generation?: number; token?: string; schedule?: boolean; before?: (tx: Tx) => Promise<void> } = {},
			): Promise<string> => {
				const token = o.token ?? `t${Math.random()}`;
				const id = await h.commit(async (tx) => {
					if (o.schedule !== false) (await tx.doc(PrStateDoc, PR, { installationId: 7 })).requeue = { token };
					await o.before?.(tx);
					const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
					return tx.createTask(
						ReviewRequeueTask,
						{
							pr: PR,
							generation: o.generation ?? st?.generation ?? 0,
							epoch: st?.epoch ?? 1,
							headSha,
							at: Date.now() - 1,
							token,
							pending,
						},
						{ ownership: { kind: "conversation" }, conversationId: conv.id },
					);
				}, ctx);
				const r = await h.waitForTask(id, ctx);
				assert.equal(r.state.outcome?.status, "completed");
				return String((r.state.outcome as { result?: unknown }).result);
			};
			const pending = (retry: number): PendingReview => ({
				generation: st?.generation ?? 0,
				reason: "opened",
				priority: false,
				full: true,
				aiEnabled: true,
				retry,
			});

			// a re-review for a generation the PR moved past does nothing
			assert.equal(await requeue(pending(1), { generation: (st?.generation ?? 0) - 1 }), "not needed");
			assert.equal((await h.snapshot(PrStateDoc, PR, ctx))?.active, null);

			// a command review that starts meanwhile replaces the scheduled re-review: the old one does nothing when due
			await route(
				h,
				"rl-cmd-1",
				{
					type: "comment",
					pr: PR,
					installationId: 7,
					commentId: 55,
					author: "maintainer",
					authorIsBot: false,
					source: "issue",
					command: { kind: "review", full: true },
				},
				settings,
				ctx,
			);
			const byCommand = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
			assert.ok(byCommand, "the command review starts");
			await h.waitForTask(byCommand, ctx);
			// it stopped too (the model is still out): its re-review is now the scheduled one, as a fresh chain
			assert.equal((await h.snapshot(PrStateDoc, PR, ctx))?.requeue?.token, String(byCommand));
			assert.match(checks.at(-1)?.summary ?? "", /retry 1 of 6/);
			assert.equal(await requeue(pending(1), { token: String(first), schedule: false }), "not needed");

			// a due re-review takes the place of a queued gate-only run (it gates too), starts with its retry count,
			// stops again and counts on
			assert.equal(
				await requeue(pending(1), {
					before: async (tx) => {
						(await tx.doc(PrStateDoc, PR, { installationId: 7 })).pending = {
							generation: st?.generation ?? 0,
							reason: "command",
							priority: true,
							full: true,
							aiEnabled: false,
							gateOnly: true,
						};
					},
				}),
				"queued",
			);
			const second = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
			assert.ok(second, "the requeued review should start");
			await h.waitForTask(second, ctx);
			assert.match(checks.at(-1)?.summary ?? "", /retry 2 of 6/);

			// the last try gives up and asks for a manual review
			assert.equal(await requeue(pending(MAX_MODEL_RETRIES)), "queued");
			const last = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
			assert.ok(last);
			const before = (await h.inspect(ctx)).tasks.filter((t) => t.record.kind === "bb.review.requeue").length;
			await h.waitForTask(last, ctx);
			const gaveUp = checks.at(-1);
			assert.equal(gaveUp?.conclusion, "failure");
			assert.match(gaveUp?.summary ?? "", /is unavailable until/);
			assert.match(gaveUp?.summary ?? "", /stopped after 6 retries\. Comment `@bumblebee review`/);
			const afterCount = (await h.inspect(ctx)).tasks.filter((t) => t.record.kind === "bb.review.requeue").length;
			assert.equal(afterCount, before, "no further re-review is scheduled");
			await closeQuietly(h);
		},
	);
});

/** The sleeping requeue tasks would otherwise hold the harness open past the test. */
async function closeQuietly(h: Harness): Promise<void> {
	for (const t of (await h.inspect(ctx)).tasks)
		if (t.record.kind === "bb.review.requeue") await h.abortTask(t.record.id, ctx).catch(() => undefined);
}
