import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { PrStateDoc, StageCarryDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { route } from "../src/durable/router.ts";
import { ReviewRequeueTask } from "../src/durable/tasks/review.ts";
import { Workspace } from "../src/git/workspace.ts";
import type { GitHubPort, PullInfo } from "../src/github/client.ts";
import { defaultHarnessesConfig, poolCapsFromConfig } from "../src/harnesses/config.ts";
import { createPiClaudeCodeAdapter } from "../src/harnesses/pi-adapter.ts";
import { HarnessRunner } from "../src/harnesses/runner.ts";
import type { HarnessAdapter } from "../src/harnesses/types.ts";
import { Admission } from "../src/models/admission.ts";
import { setServices } from "../src/runtime.ts";

/** The tools a conversation has been offered so far (system messages add and remove them). */
function toolsOf(messages: readonly unknown[]): string[] {
	const names = new Set<string>();
	for (const m of messages as { role?: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[]) {
		if (m.role !== "system") continue;
		for (const t of m.toolsAdded ?? []) names.add(t.name);
		for (const t of m.toolsRemoved ?? []) names.delete(t.name);
	}
	return [...names];
}

/**
 * The hunter (scripted Opus) finishes, then OCR hits its usage limit: the review stops. Its re-review must get the
 * hunter's finished run back from the carry, not pay for it again, even without the whole-stage output.
 */
describe("a re-review reuses the finished subagent runs of the review it replaces", () => {
	it("carries the hunter's run by its key and doesn't call the model again", { timeout: 60_000 }, async () => {
		const root = mkdtempSync(join(tmpdir(), "bb-carry-"));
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
		let nextId = 100;
		const checks: { summary?: string }[] = [];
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

		// a scripted Opus: the hunter submits its unit via submit_result, anything else just answers
		const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
		faux.setResponses(
			Array.from(
				{ length: 20 },
				() => (c: { messages: readonly unknown[] }) =>
					toolsOf(c.messages).includes("submit_result")
						? fauxAssistantMessage(
								fauxToolCall("submit_result", {
									result: {
										summary: "Adds a sum helper.",
										ledger: [{ item: "sum", kind: "symbol", invariant: "returns a + b", holds: "yes" }],
										findings: [],
									},
								}),
								{ stopReason: "toolUse" },
							)
						: fauxAssistantMessage("ok"),
			),
		);
		const models = createModels();
		models.setProvider(faux.provider);
		const config = loadConfig({ BB_DATA_DIR: dataDir, BB_DEBOUNCE_MS: "0", BB_TOOLS_DIR: toolsDir, BB_CODEMODE: "0" });
		const harnessesConfig = defaultHarnessesConfig();
		const admission = new Admission({ caps: poolCapsFromConfig(harnessesConfig) });
		// Precision (`agy`) hits a long usage-limit cooldown; Hunter (`pi-claude-code`) finishes cleanly.
		const agyRateLimited: HarnessAdapter = {
			kind: "agy",
			tracksReads: true,
			checkReady: async () => ({ ok: true }),
			run: async () => ({
				status: "failed",
				failureKind: "rate_limit",
				detail: "agy usage limit reached",
				retryAt: Date.now() + 3600_000,
			}),
		};
		const harnesses = new HarnessRunner(harnessesConfig, admission, {
			agy: agyRateLimited,
			"pi-claude-code": createPiClaudeCodeAdapter({ models: () => models }),
		});
		const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
		setServices({
			config,
			log: pino({ level: "silent" }),
			models,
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
		const h = await openHarness(new MemoryStorage(), models);
		after(async () => {
			for (const t of (await h.inspect(ctx)).tasks)
				if (t.record.kind === "bb.review.requeue") await h.abortTask(t.record.id, ctx).catch(() => undefined);
			await h.close(ctx);
			rmSync(root, { recursive: true, force: true });
		});
		h.resume();

		const PR = "acme/demo#1" as const;
		await route(
			h,
			"carry-open-1",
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
		assert.ok(first);
		await h.waitForTask(first, ctx);
		assert.match(checks.at(-1)?.summary ?? "", /agy\/gemini-4-neon is unavailable until/);
		const calls = faux.state.callCount;
		assert.ok(calls > 0, "the hunter talked to the model");

		// the hunter's finished run is kept by its key; drop the whole-stage copy so only the run can carry it
		const carry = await h.snapshot(StageCarryDoc, PR, ctx);
		const hunterRuns = Object.keys(carry?.subagents ?? {}).filter((k) => k.startsWith("hunt-"));
		assert.equal(hunterRuns.length, 1, JSON.stringify(Object.keys(carry?.subagents ?? {})));
		await h.commit(async (tx) => {
			delete (await tx.doc(StageCarryDoc, PR, null)).stages.hunt;
		}, ctx);

		// fire the scheduled re-review now
		const st = await h.snapshot(PrStateDoc, PR, ctx);
		const token = st?.requeue?.token;
		assert.ok(token);
		const id = await h.commit(async (tx) => {
			const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
			return tx.createTask(
				ReviewRequeueTask,
				{
					pr: PR,
					generation: st?.generation ?? 0,
					epoch: st?.epoch ?? 1,
					headSha,
					at: Date.now() - 1,
					token,
					pending: {
						generation: st?.generation ?? 0,
						reason: "opened",
						priority: false,
						full: true,
						aiEnabled: true,
						retry: 1,
					},
				},
				{ ownership: { kind: "conversation" }, conversationId: conv.id },
			);
		}, ctx);
		await h.waitForTask(id, ctx);
		const second = (await h.snapshot(PrStateDoc, PR, ctx))?.active?.taskId;
		assert.ok(second, "the re-review started");
		await h.waitForTask(second, ctx);
		// it stopped on OCR again, but the hunter came from the carry: no new model call
		assert.match(checks.at(-1)?.summary ?? "", /retry 2 of 6/);
		assert.equal(faux.state.callCount, calls, "the hunter's run was reused, not paid for again");
	});
});
