import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage, type TaskId } from "@earendil-works/pi-durable";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { LedgerDoc, OverviewDoc, PrStateDoc, SlotsDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { route } from "../src/durable/router.ts";
import { Workspace } from "../src/git/workspace.ts";
import type { GitHubPort, PullInfo, ReviewInfo } from "../src/github/client.ts";
import { defaultHarnessesConfig } from "../src/harnesses/config.ts";
import { HarnessRunner } from "../src/harnesses/runner.ts";
import { Admission } from "../src/models/admission.ts";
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
			const pullBodies: string[] = [];
			let pullBody = "Just a text file";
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
				body: pullBody,
				cloneUrl: repoDir,
				defaultBranch: "main",
			};

			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => ({ ...pull, body: pullBody }),
				listOpenPulls: async () => [{ ...pull, body: pullBody }],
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
				updatePullBody: async (_o, _r, _n, body) => {
					pullBodies.push(body);
					pullBody = body;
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
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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
			// Bounded PR description was written preserving the author's body
			assert.equal(pullBodies.length, 1);
			assert.ok(pullBodies[0]!.startsWith("Just a text file"));
			assert.match(pullBodies[0]!, /<!-- bb:description:start -->/);
			assert.match(pullBodies[0]!, /<!-- bb:description:end -->/);
			assert.match(pullBodies[0]!, /Confidence: 3\/5/);
			assert.match(pullBodies[0]!, /Merge Confidence: 3 \/ 5/);
			assert.match(pullBodies[0]!, /issuecomment-500/);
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

	it(
		"auto-approval opt-in: an ineligible run dismisses a standing Bumblebee approval and reports why",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-approve-"));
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
			mkdirSync(join(repoDir, ".bumblebee"));
			writeFileSync(join(repoDir, ".bumblebee", "config.yml"), "confidence:\n  autoApprove: true\n");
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
			const pullBodies: string[] = [];
			let pullBody = "Just a text file";
			let nextId = 100;
			const approved: string[] = [];
			const dismissed: number[] = [];
			const reviews: ReviewInfo[] = [
				{ id: 7, body: "", user: "bumblebee[bot]", state: "APPROVED", commitId: "an-older-head" },
				{ id: 8, body: "", user: "carol", state: "APPROVED", commitId: "an-older-head" },
			];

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
				body: pullBody,
				cloneUrl: repoDir,
				defaultBranch: "main",
			};

			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => ({ ...pull, body: pullBody }),
				listOpenPulls: async () => [{ ...pull, body: pullBody }],
				permission: async () => "write",
				createReview: async () => ({ id: nextId++ }),
				listReviewComments: async () => [],
				listReviews: async () => reviews,
				approvePull: async (_o, _r, _n, a) => {
					approved.push(a.commitId);
					return { id: nextId++ };
				},
				dismissReview: async (_o, _r, _n, id) => {
					dismissed.push(id);
					const r = reviews.find((x) => x.id === id);
					if (r) r.state = "DISMISSED";
				},
				replyToComment: async () => ({ id: nextId++ }),
				listIssueComments: async () => summaries.map((body, i) => ({ id: 500 + i, body, user: "bumblebee[bot]" })),
				createIssueComment: async (_o, _r, _n, body) => {
					summaries.push(body);
					return { id: 500 + summaries.length - 1 };
				},
				updateIssueComment: async (_o, _r, id, body) => {
					summaries[id - 500] = body;
				},
				updatePullBody: async (_o, _r, _n, body) => {
					pullBodies.push(body);
					pullBody = body;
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
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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

			// a bot-authored, not fully AI-reviewed PR is not eligible: nothing approved, only our approval withdrawn
			assert.deepEqual(approved, []);
			assert.deepEqual(dismissed, [7]);
			assert.equal(summaries.length, 1);
			assert.match(summaries[0]!, /Auto-approval: not eligible/);
			assert.match(summaries[0]!, /PR author is a bot/);
			assert.match(summaries[0]!, /coverage is incomplete/);
		},
	);

	it(
		"C1: Check Run still succeeds and lastReviewedSha advances if updatePullBody throws",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-c1-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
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
						GIT_CONFIG_GLOBAL: "/dev/null",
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
				body: "Author description",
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
				updatePullBody: async () => {
					throw new Error("403 forbidden");
				},
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async () => ({ id: nextId++ }),
				updateCheckRun: async (_o, _r, _id, a) => {
					updatedChecks.push(a);
				},
				findCheckRun: async () => undefined,
			};

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0" });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			setServices({
				config,
				log: pino({ level: "silent" }),
				models: createModels(),
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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
			try {
				h.resume();
				const PR = "acme/c1#1";
				await route(
					h,
					"pub-c1-open",
					{
						type: "pr",
						action: "opened",
						snap: {
							installationId: 7,
							pr: PR,
							owner: "acme",
							repo: "c1",
							number: 1,
							headSha,
							baseSha,
							baseRef: "main",
							author: "dependabot[bot]",
							authorIsBot: true,
							draft: false,
							title: "Add notes",
							body: "Author description",
						},
					},
					settings,
					ctx,
				);
				const taskId = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
				assert.ok(taskId);
				const settled = await h.waitForTask(taskId, ctx);
				assert.equal(settled.state.outcome?.status, "completed");
				assert.deepEqual(settled.state.outcome.result, { conclusion: "success", posted: 0 });
				assert.equal(updatedChecks[0]?.conclusion, "success");
				assert.equal(summaries.length, 1);
				const st = await h.snapshot(PrStateDoc, PR, ctx);
				assert.equal(st?.lastReviewedSha, headSha);
			} finally {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it(
		"M14: strips existing description markers when description.enabled is false while preserving author body",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-m14-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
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
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_AUTHOR_NAME: "Test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "Test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
				}).trim();

			execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
			mkdirSync(join(repoDir, ".bumblebee"), { recursive: true });
			writeFileSync(join(repoDir, ".bumblebee", "config.yml"), "description:\n  enabled: false\n");
			git("add", ".");
			git("commit", "-m", "init disabled description");
			const baseSha = git("rev-parse", "HEAD");

			git("checkout", "-b", "feat");
			writeFileSync(join(repoDir, "notes.txt"), "hello world\n");
			git("add", ".");
			git("commit", "-m", "add notes");
			const headSha = git("rev-parse", "HEAD");
			git("update-ref", "refs/pull/1/head", headSha);
			git("checkout", "main");

			let pullBody = "Author intro\n\n<!-- bb:description:start -->\nold content\n<!-- bb:description:end -->";
			const pullBodies: string[] = [];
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
				body: pullBody,
				cloneUrl: repoDir,
				defaultBranch: "main",
			};
			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => ({ ...pull, body: pullBody }),
				listOpenPulls: async () => [{ ...pull, body: pullBody }],
				permission: async () => "write",
				createReview: async () => ({ id: nextId++ }),
				listReviewComments: async () => [],
				listReviews: async () => [],
				replyToComment: async () => ({ id: nextId++ }),
				listIssueComments: async () => [],
				createIssueComment: async () => ({ id: nextId++ }),
				updateIssueComment: async () => undefined,
				updatePullBody: async (_o, _r, _n, body) => {
					pullBodies.push(body);
					pullBody = body;
				},
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async () => ({ id: nextId++ }),
				updateCheckRun: async () => undefined,
				findCheckRun: async () => undefined,
			};

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0" });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			setServices({
				config,
				log: pino({ level: "silent" }),
				models: createModels(),
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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
			try {
				h.resume();
				const PR = "acme/m14#1";
				await route(
					h,
					"pub-m14-open",
					{
						type: "pr",
						action: "opened",
						snap: {
							installationId: 7,
							pr: PR,
							owner: "acme",
							repo: "m14",
							number: 1,
							headSha,
							baseSha,
							baseRef: "main",
							author: "dependabot[bot]",
							authorIsBot: true,
							draft: false,
							title: "Add notes",
							body: pullBody,
						},
					},
					settings,
					ctx,
				);
				const taskId = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
				assert.ok(taskId);
				const settled = await h.waitForTask(taskId, ctx);
				assert.equal(settled.state.outcome?.status, "completed");
				assert.deepEqual(pullBodies, ["Author intro"]);
			} finally {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it(
		"M14: strips existing description markers when top-level config.enabled is false",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-top-disabled-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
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
						GIT_CONFIG_GLOBAL: "/dev/null",
						GIT_AUTHOR_NAME: "Test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "Test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
				}).trim();

			execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
			mkdirSync(join(repoDir, ".bumblebee"), { recursive: true });
			writeFileSync(join(repoDir, ".bumblebee", "config.yml"), "enabled: false\n");
			git("add", ".");
			git("commit", "-m", "init disabled repo");
			const baseSha = git("rev-parse", "HEAD");

			git("checkout", "-b", "feat");
			writeFileSync(join(repoDir, "notes.txt"), "hello world\n");
			git("add", ".");
			git("commit", "-m", "add notes");
			const headSha = git("rev-parse", "HEAD");
			git("update-ref", "refs/pull/1/head", headSha);
			git("checkout", "main");

			let pullBody = "Author top\n\n<!-- bb:description:start -->\nold\n<!-- bb:description:end -->";
			const pullBodies: string[] = [];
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
				title: "Add notes",
				body: pullBody,
				cloneUrl: repoDir,
				defaultBranch: "main",
			};
			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => ({ ...pull, body: pullBody }),
				listOpenPulls: async () => [{ ...pull, body: pullBody }],
				permission: async () => "write",
				createReview: async () => ({ id: nextId++ }),
				listReviewComments: async () => [],
				listReviews: async () => [],
				replyToComment: async () => ({ id: nextId++ }),
				listIssueComments: async () => [],
				createIssueComment: async () => ({ id: nextId++ }),
				updateIssueComment: async () => undefined,
				updatePullBody: async (_o, _r, _n, body) => {
					pullBodies.push(body);
					pullBody = body;
				},
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async () => ({ id: nextId++ }),
				updateCheckRun: async () => undefined,
				findCheckRun: async () => undefined,
			};

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0" });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			setServices({
				config,
				log: pino({ level: "silent" }),
				models: createModels(),
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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
			try {
				h.resume();
				const PR = "acme/topdis#1";
				await route(
					h,
					"pub-topdis-open",
					{
						type: "pr",
						action: "opened",
						snap: {
							installationId: 7,
							pr: PR,
							owner: "acme",
							repo: "topdis",
							number: 1,
							headSha,
							baseSha,
							baseRef: "main",
							author: "alice",
							authorIsBot: false,
							draft: false,
							title: "Add notes",
							body: pullBody,
						},
					},
					settings,
					ctx,
				);
				const taskId = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
				assert.ok(taskId);
				const settled = await h.waitForTask(taskId, ctx);
				assert.equal(settled.state.outcome?.status, "completed");
				assert.deepEqual(settled.state.outcome.result, { conclusion: "disabled", posted: 0 });
				assert.deepEqual(pullBodies, ["Author top"]);
			} finally {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it(
		"gateOnly run reuses PrState.aiCoverage and cached OverviewDoc without invoking AI stages or showing AI disabled",
		{
			timeout: 30_000,
		},
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-pub-gateonly-"));
			const repoDir = join(root, "origin");
			const dataDir = join(root, "data");
			const toolsDir = join(root, "bin");
			mkdirSync(toolsDir, { recursive: true });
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
						GIT_CONFIG_GLOBAL: "/dev/null",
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

			let pullBody = "Author text";
			const pullBodies: string[] = [];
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
				author: "alice",
				authorType: "User",
				title: "Add notes",
				body: pullBody,
				cloneUrl: repoDir,
				defaultBranch: "main",
			};
			const gh: GitHubPort = {
				token: async () => "",
				pull: async () => ({ ...pull, body: pullBody }),
				listOpenPulls: async () => [{ ...pull, body: pullBody }],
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
				updatePullBody: async (_o, _r, _n, body) => {
					pullBodies.push(body);
					pullBody = body;
				},
				addReaction: async () => undefined,
				reviewThreads: async () => [],
				resolveThread: async () => true,
				createCheckRun: async () => ({ id: nextId++ }),
				updateCheckRun: async () => undefined,
				findCheckRun: async () => undefined,
			};

			const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0" });
			const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
			setServices({
				config,
				log: pino({ level: "silent" }),
				models: createModels(),
				harnesses: new HarnessRunner(defaultHarnessesConfig(), new Admission()),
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
			try {
				h.resume();
				const PR = "acme/gate#1";
				await h.commit(async (tx) => {
					const st = await tx.doc(PrStateDoc, PR, { installationId: 7 });
					st.headSha = headSha;
					st.baseSha = baseSha;
					st.baseRef = "main";
					st.author = "alice";
					st.authorIsBot = false;
					st.generation = 1;
					st.epoch = 1;
					st.lastReviewedSha = headSha;
					st.aiCoverage = { sha: headSha, full: true, reasons: [] };

					const ov = await tx.doc(OverviewDoc, PR, null);
					ov.overview = {
						sha: headSha,
						baseSha,
						mergeBase: baseSha,
						totalLines: 1,
						tldr: "Cached branch TL;DR.",
						changeType: "engineering",
						humanReview: [],
					};

					const l = await tx.doc(LedgerDoc, PR, null);
					l.entries.fp_waivable = {
						fp: "fp_waivable",
						origin: "ai:ocr",
						rule: "r1",
						path: "notes.txt",
						startLine: 1,
						endLine: 1,
						side: "RIGHT",
						severity: "high",
						title: "Waivable issue",
						deterministic: false,
						blocking: false,
						status: "open",
						firstSeenSha: headSha,
						lastSeenSha: headSha,
						commentId: 10,
						threadId: "T10",
						inSummary: false,
						waiver: null,
						suppressedBy: null,
					};
				}, ctx);

				await route(
					h,
					"pub-gate-waive",
					{
						type: "comment",
						installationId: 7,
						pr: PR,
						commentId: 900,
						author: "maintainer",
						authorIsBot: false,
						command: { kind: "waive", fp: "fp_waivable", reason: "accepted" },
					},
					settings,
					ctx,
				);

				let taskId: TaskId | undefined;
				const deadline = Date.now() + 10_000;
				while (Date.now() < deadline) {
					const snap = await h.snapshot(PrStateDoc, PR, ctx);
					if (snap?.active?.taskId) {
						taskId = snap.active.taskId;
						break;
					}
					await new Promise((r) => setTimeout(r, 25));
				}
				assert.ok(taskId, "waive requeue should start a gateOnly review task");
				const settled = await h.waitForTask(taskId, ctx);
				assert.equal(settled.state.outcome?.status, "completed");
				assert.deepEqual(settled.state.outcome.result, { conclusion: "success", posted: 0 });

				const finalBody = pullBodies.at(-1) ?? "";
				assert.match(finalBody, /Cached branch TL;DR\./);
				assert.match(finalBody, /Merge Confidence: 5 \/ 5 — Ready to merge/);
				assert.ok(!finalBody.includes("AI disabled"), "gateOnly must not show AI disabled");
				assert.ok(!finalBody.includes("cached from"), "same-head gateOnly overview is not stale");
			} finally {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
});
