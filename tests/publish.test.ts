import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { LedgerDoc, PrStateDoc, SlotsDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { route } from "../src/durable/router.ts";
import { Workspace } from "../src/git/workspace.ts";
import type { GitHubPort, PullInfo } from "../src/github/client.ts";
import { buildRoles } from "../src/models/index.ts";
import { setServices } from "../src/runtime.ts";

/**
 * End-to-end hermetic review test (prepare → scan → ai[off] → publish → finish) using a temporary local git repo
 * and a fake GitHubPort. Exercises Publisher outbox, Check Run lifecycle, sticky summary, LedgerDoc, and slot release.
 */
describe("ReviewTask end-to-end publish lifecycle (fake GitHubPort)", () => {
	it(
		"runs prepare → scan → publish → finish, updates Check Run & summary, and advances lastReviewedSha",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-test-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
			// Deterministic stub betterleaks (writes empty JSON report, exits 0); osv/opengrep don't apply to a .txt PR.
			const stubBetterleaks = join(toolsDir, "betterleaks");
			writeFileSync(
				stubBetterleaks,
				'#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "--report-path" ]; then printf "[]" > "$2"; break; fi\n  shift\ndone\nexit 0\n',
			);
			chmodSync(stubBetterleaks, 0o755);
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
			writeFileSync(join(repoDir, "README.md"), "# demo\n");
			git("add", ".");
			git("commit", "-m", "init");
			const baseSha = git("rev-parse", "HEAD");

			git("checkout", "-b", "feat");
			writeFileSync(join(repoDir, "notes.txt"), "hello world\n");
			git("add", ".");
			git("commit", "-m", "add notes");
			const headSha = git("rev-parse", "HEAD");
			git("update-ref", "refs/pull/1/head", headSha);
			git("checkout", "main");

			const createdChecks: unknown[] = [];
			const updatedChecks: { conclusion?: string; title?: string }[] = [];
			const summaries: string[] = [];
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
				author: "dependabot[bot]",
				authorType: "Bot",
				title: "Add notes",
				body: "Just a text file",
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
				listIssueComments: async () => summaries.map((body, i) => ({ id: 500 + i, body, user: "bumblebee[bot]" })),
				createIssueComment: async (_o, _r, _n, body) => {
					summaries.push(body);
					return { id: 500 + summaries.length - 1 };
				},
				updateIssueComment: async (_o, _r, id, body) => {
					summaries[id - 500] = body;
				},
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async (_o, _r, a) => {
					createdChecks.push(a);
					return { id: nextId++ };
				},
				updateCheckRun: async (_o, _r, _id, a) => {
					updatedChecks.push(a);
				},
				findCheckRun: async () => undefined,
			};

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0" });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			const silentLog = pino({ level: "silent" });
			setServices({
				config,
				log: silentLog,
				models: createModels(),
				roles: buildRoles(config.models),
				admission: {} as never,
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

			const PR = "acme/demo#1";
			await route(
				h,
				"pub-open-1",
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
						author: "dependabot[bot]",
						authorIsBot: true,
						draft: false,
						title: "Add notes",
						body: "Just a text file",
					},
				},
				settings,
				ctx,
			);

			const taskId = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
			assert.ok(taskId, "review task should have started");
			const settled = await h.waitForTask(taskId, ctx);
			assert.equal(settled.state.outcome?.status, "completed");
			assert.deepEqual(settled.state.outcome.result, { conclusion: "success", posted: 0 });

			// Check Run was created and completed as success
			assert.equal(createdChecks.length, 1);
			assert.equal(updatedChecks.length, 1);
			assert.equal(updatedChecks[0]?.conclusion, "success");
			// Sticky summary was posted
			assert.equal(summaries.length, 1);
			assert.match(summaries[0]!, /<!-- bb:summary -->/);
			assert.match(summaries[0]!, /Merge gate: ✅ passed/);
			// PrState advanced and slot released
			const st = await h.snapshot(PrStateDoc, PR, ctx);
			assert.equal(st?.lastReviewedSha, headSha);
			assert.equal(st?.active, null);
			const slots = await h.snapshot(SlotsDoc, ctx);
			assert.equal(Object.keys(slots?.held ?? {}).length, 0);
			// Ledger doc exists with no findings
			const ledger = await h.snapshot(LedgerDoc, PR, ctx);
			assert.deepEqual(ledger?.entries, {});
		},
	);
});
