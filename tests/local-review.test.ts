import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { HarnessAdapter } from "../src/harnesses/types.ts";
import { renderLocal } from "../src/local/render.ts";
import { reviewLocal } from "../src/local/review.ts";
import { localRepoId } from "../src/review/pipeline.ts";
import type { ProgressSnapshot } from "../src/review/progress.ts";

/**
 * `bumblebee review` against a throwaway repository, with stub scanners and (for the AI run) a scripted model:
 * nothing here reaches GitHub or a paid model.
 */
describe("local review", () => {
	const root = mkdtempSync(join(tmpdir(), "bb-local-"));
	const repo = join(root, "repo");
	const tools = join(root, "bin");
	const saved = { ...process.env };
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, ...args], {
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
	const stub = (name: string, body: string) => {
		writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(tools, name), 0o755);
	};

	before(() => {
		mkdirSync(tools, { recursive: true });
		stub(
			"betterleaks",
			'while [ "$#" -gt 0 ]; do\n  if [ "$1" = "--report-path" ]; then printf "[]" > "$2"; break; fi\n  shift\ndone\nexit 0',
		);
		stub("opengrep", 'echo \'{"results":[],"errors":[]}\'');
		// never the real OCR (it would call Sol): every call fails, without a usage limit
		stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
		process.env.BB_DATA_DIR = join(root, "data");
		process.env.BB_TOOLS_DIR = tools;
		process.env.BB_CODEMODE = "0";
		// the built-in role defaults (agy + Claude), whatever this checkout's or this user's harnesses.yml says
		writeFileSync(join(root, "harnesses.yml"), "{}\n");
		process.env.BB_HARNESS_CONFIG = join(root, "harnesses.yml");
		process.env.BB_LOG_LEVEL = "silent";
		execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
		mkdirSync(join(repo, ".bumblebee"), { recursive: true });
		writeFileSync(join(repo, ".bumblebee", "config.yml"), "checks: { design: false }\n");
		writeFileSync(join(repo, "README.md"), "# demo\n");
		git("add", ".");
		git("commit", "-m", "init");
		git("checkout", "-b", "feat");
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "src", "sum.ts"), "export const sum = (a: number, b: number) => a + b;\n");
		// the branch turns Bumblebee off for itself: policy comes from the base, so this must not apply
		writeFileSync(join(repo, ".bumblebee", "config.yml"), "enabled: false\nai: false\n");
		git("add", ".");
		git("commit", "-m", "add sum");
		// an uncommitted edit is not reviewed
		writeFileSync(join(repo, "src", "sum.ts"), "export const sum = 1;\n");
	});
	after(() => {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
		Object.assign(process.env, saved);
		rmSync(root, { recursive: true, force: true });
	});

	it(
		"reviews the branch's commits against its base, without AI, with base-branch policy",
		{ timeout: 60_000 },
		async () => {
			const lines: string[] = [];
			const out = await reviewLocal({ repo, base: "main", ai: false, onProgress: (l) => lines.push(l) });
			assert.equal(out.kind, "done", JSON.stringify(out));
			if (out.kind !== "done") return;
			const r = out.report;
			assert.equal(r.repo, localRepoId(execFileSync("realpath", [repo], { encoding: "utf8" }).trim()));
			assert.equal(r.head.sha, git("rev-parse", "HEAD"));
			assert.equal(r.base.sha, git("rev-parse", "main"));
			assert.deepEqual(r.plan.units > 0, true);
			assert.equal(r.gate.conclusion, "success", JSON.stringify(r.gate));
			assert.deepEqual(
				r.scans.filter((x) => x.security).map((x) => [x.scanner, x.completion]),
				[
					["betterleaks", "ok"],
					["opengrep", "ok"],
				],
			);
			// AI off: never "ready to merge" on a review nobody read
			assert.equal(r.confidence.band, 3);
			assert.deepEqual(r.aiCoverage.reasons, ["AI review not requested (--no-ai)"]);
			assert.ok(lines.some((l) => /uncommitted changes are not reviewed/.test(l)));
			assert.match(renderLocal(r, "text"), /Merge gate: ✅ passed/);
			assert.match(renderLocal(r, "md"), /^# Bumblebee review: `HEAD`/);
			assert.doesNotThrow(() => JSON.parse(renderLocal(r, "json")));
			// a stage's unread files come with the reason it didn't read them
			const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
			const gapped = renderLocal(
				{
					...r,
					design: { status: "partial" },
					gaps: [{ stage: "design review", paths, reason: "openai cooling\n(rate_limit)" }],
					measured: {
						timings: {
							totalMs: 65 * 60_000,
							stages: [
								{
									name: "precision",
									state: "done",
									startMs: 0,
									endMs: 34 * 60_000,
									jobs: 1,
									ran: 1,
									reused: 0,
									failed: 0,
									slotMs: 0,
								},
								{
									name: "verify",
									state: "done",
									startMs: 34 * 60_000,
									endMs: 55 * 60_000,
									jobs: 19,
									ran: 19,
									reused: 0,
									failed: 0,
									slotMs: 0,
								},
							],
							jobs: [],
							pauses: [{ why: "openai cooling down", startMs: 60_000, ms: 4 * 60_000 }],
						},
						verifier: {
							claims: 142,
							chunks: 19,
							failedChunks: 0,
							reruns: 2,
							invalidRefutations: 1,
							invalidConfirmations: 3,
						},
					},
				},
				"text",
			);
			assert.match(gapped, /Time: 65m of AI review \(precision 0–34m · verify 34–55m\); 4m paused for rate limits/);
			assert.match(
				gapped,
				/Verifier: 142 claim\(s\) in 19 chunk\(s\), 2 rerun; 4 verdict\(s\) quoted no code from a related file/,
			);
			assert.match(gapped, /Design review: partial/);
			assert.match(
				gapped,
				/design review didn't read 7 file\(s\) \(a\.ts, b\.ts, c\.ts, d\.ts, e\.ts, \+2 more\): openai cooling \(rate_limit\)/,
			);
			// commit expressions work too
			const again = await reviewLocal({ repo, base: "HEAD~1", head: "feat", ai: false });
			assert.equal(again.kind, "done");

			// every run removes its worktree and pinned refs, however it ended
			assert.deepEqual(readdirSync(join(root, "data", "worktrees")), []);
			const mirrors = readdirSync(join(root, "data", "mirrors"));
			assert.equal(mirrors.length, 1);
			const pinned = execFileSync(
				"git",
				["-C", join(root, "data", "mirrors", mirrors[0] ?? ""), "for-each-ref", "refs/bb/local/run"],
				{
					encoding: "utf8",
				},
			);
			assert.equal(pinned.trim(), "");

			// a base that turns Bumblebee off: nothing runs, as on GitHub
			git("branch", "off", "feat");
			const off = await reviewLocal({ repo, base: "off", head: "feat", ai: false });
			assert.equal(off.kind, "disabled");

			// a commit that doesn't exist fails with a message, before anything runs
			const missing = await reviewLocal({ repo, base: "no-such-branch", ai: false });
			assert.equal(missing.kind, "failed");
			if (missing.kind === "failed") assert.match(missing.message, /base `no-such-branch` is not a commit/);

			// anything credential-shaped in model output never reaches the printed report
			const leaky = {
				...r,
				inline: [
					{
						fp: "x",
						path: "src/sum.ts",
						line: 1,
						endLine: 1,
						severity: "high" as const,
						title: "Hard-coded key AKIAABCDEFGHIJKLMNOP",
						body: "the key AKIAABCDEFGHIJKLMNOP is committed",
						source: "AI review (hunt)",
						blocking: false,
						verified: true,
					},
				],
			};
			for (const f of ["text", "md", "json"] as const)
				assert.doesNotMatch(renderLocal(leaky, f), /AKIAABCDEFGHIJKLMNOP/);
		},
	);

	it(
		"runs the AI stages with a scripted Opus: the hunter reads the change and reports",
		{ timeout: 60_000 },
		async () => {
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-6" }] });
			const seen: string[] = [];
			const toolsOf = (messages: readonly unknown[]): string[] => {
				const names = new Set<string>();
				for (const m of messages as {
					role?: string;
					toolsAdded?: { name: string }[];
					toolsRemoved?: { name: string }[];
				}[]) {
					if (m.role !== "system") continue;
					for (const t of m.toolsAdded ?? []) names.add(t.name);
					for (const t of m.toolsRemoved ?? []) names.delete(t.name);
				}
				return [...names];
			};
			const respond = (names: readonly string[]) => {
				seen.push(names.join(","));
				if (names.includes("submit_result"))
					return fauxAssistantMessage(
						fauxToolCall("submit_result", {
							result: {
								summary: "Adds a sum helper.",
								ledger: [{ item: "sum", kind: "symbol", invariant: "returns a + b", holds: "yes" }],
								findings: [],
							},
						}),
						{ stopReason: "toolUse" },
					);
				return fauxAssistantMessage("nothing to do");
			};
			faux.setResponses(Array.from({ length: 20 }, () => (ctx) => respond(toolsOf(ctx.messages))));
			const models = createModels();
			models.setProvider(faux.provider);
			const failingAgy: HarnessAdapter = {
				kind: "agy",
				tracksReads: true,
				checkReady: async () => ({ ok: true }),
				run: async () => ({ status: "failed", failureKind: "other", detail: "agy: stubbed out" }),
			};
			const snaps: ProgressSnapshot[] = [];
			const out = await reviewLocal({
				repo,
				base: "main",
				ai: true,
				models,
				adapters: { agy: failingAgy },
				onSnapshot: (x) => snaps.push(x),
			});
			assert.equal(out.kind, "done", JSON.stringify(out));
			if (out.kind !== "done") return;
			const r = out.report;
			const last = snaps.at(-1);
			assert.ok(last?.finished, "the last snapshot is the finished one");
			const hunt = last.stages.find((x) => x.name === "hunt");
			assert.deepEqual(hunt && { state: hunt.state, total: hunt.total, settled: hunt.settled, failed: hunt.failed }, {
				state: "done",
				total: 1,
				settled: 1,
				failed: 0,
			});
			assert.equal(last.stages.find((x) => x.name === "precision")?.failed, 1);
			assert.ok(
				snaps.some((x) => x.stages.some((st) => st.name === "hunt" && st.state === "running")),
				"the hunter was seen running",
			);
			assert.ok(
				seen.some((s) => s.includes("submit_result")),
				`the hunter ran: ${seen.join(" | ")}`,
			);
			assert.equal(r.ai.status, "done", JSON.stringify(r.ai));
			assert.ok(r.ai.models.includes("pi-claude-code/claude-opus-5-6"), JSON.stringify(r.ai.models));
			assert.equal(r.inline.length, 0);
			assert.equal(r.aiCoverage.full, false);
			assert.ok(
				r.gaps.some((g) => /precision/i.test(g.stage)),
				JSON.stringify(r.gaps),
			);
		},
	);
	it(
		"stops with a note when a model is rate-limited, cleans up, and the next run picks up what it finished",
		{ timeout: 90_000 },
		async () => {
			let hunts = 0;
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-6" }] });
			faux.setResponses(
				Array.from({ length: 40 }, () => (ctx) => {
					const offered = (ctx.messages as { role?: string; toolsAdded?: { name: string }[] }[]).some(
						(m) => m.role === "system" && (m.toolsAdded ?? []).some((t) => t.name === "submit_result"),
					);
					if (!offered) return fauxAssistantMessage("ok");
					hunts++;
					return fauxAssistantMessage(
						fauxToolCall("submit_result", {
							result: { summary: "Adds a sum helper.", ledger: [], findings: [] },
						}),
						{ stopReason: "toolUse" },
					);
				}),
			);
			const models = createModels();
			models.setProvider(faux.provider);
			const runs = join(root, "data", "local-runs");
			const rateLimitedAgy: HarnessAdapter = {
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
			const okAgy: HarnessAdapter = {
				kind: "agy",
				tracksReads: true,
				checkReady: async () => ({ ok: true }),
				run: async (_rt, req) => ({
					status: "done",
					data: req.schema.parse({ findings: [] }),
					harness: "agy",
					model: "gemini-4-neon",
					tokens: 50,
					reads: [],
					tracksReads: true,
					calls: 1,
				}),
			};
			const out = await reviewLocal({ repo, base: "main", ai: true, models, adapters: { agy: rateLimitedAgy } });
			assert.equal(out.kind, "unavailable", JSON.stringify(out));
			if (out.kind !== "unavailable") return;
			assert.match(out.note, /agy\/gemini-4-neon is unavailable until/);
			assert.equal(out.gaveUp, false);
			assert.ok((out.retryAt ?? 0) > Date.now());
			assert.deepEqual(readdirSync(join(root, "data", "worktrees")), [], "the stopped run cleaned up");
			assert.equal(hunts, 1, "the hunter finished before the run stopped");
			assert.equal(readdirSync(runs).length, 1, "the stopped run kept its finished work");

			const lines: string[] = [];
			const again = await reviewLocal({
				repo,
				base: "main",
				ai: true,
				models,
				adapters: { agy: okAgy },
				onProgress: (l) => lines.push(l),
			});
			assert.equal(again.kind, "done", JSON.stringify(again));
			assert.equal(hunts, 1, "the hunter's finished unit was reused");
			assert.ok(
				lines.some((l) => /picking up where the last run of this review stopped/.test(l)),
				lines.join("\n"),
			);
			assert.deepEqual(readdirSync(runs), [], "a finished review drops what was kept");
		},
	);
	it(
		"keeps what it finished when it's cancelled while waiting for a model (--wait), for the next run",
		{ timeout: 90_000 },
		async () => {
			let hunts = 0;
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-6" }] });
			faux.setResponses(
				Array.from({ length: 40 }, () => (ctx) => {
					const offered = (ctx.messages as { role?: string; toolsAdded?: { name: string }[] }[]).some(
						(m) => m.role === "system" && (m.toolsAdded ?? []).some((t) => t.name === "submit_result"),
					);
					if (!offered) return fauxAssistantMessage("ok");
					hunts++;
					return fauxAssistantMessage(
						fauxToolCall("submit_result", {
							result: { summary: "Adds a sum helper.", ledger: [], findings: [] },
						}),
						{ stopReason: "toolUse" },
					);
				}),
			);
			const models = createModels();
			models.setProvider(faux.provider);
			const rateLimitedAgy: HarnessAdapter = {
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
			const okAgy: HarnessAdapter = {
				kind: "agy",
				tracksReads: true,
				checkReady: async () => ({ ok: true }),
				run: async (_rt, req) => ({
					status: "done",
					data: req.schema.parse({ findings: [] }),
					harness: "agy",
					model: "gemini-4-neon",
					tokens: 50,
					reads: [],
					tracksReads: true,
					calls: 1,
				}),
			};
			const stop = new AbortController();
			const out = await reviewLocal({
				repo,
				base: "main",
				ai: true,
				wait: true,
				models,
				adapters: { agy: rateLimitedAgy },
				signal: stop.signal,
				onProgress: (l) => {
					if (/waiting \(until/.test(l)) stop.abort();
				},
			});
			assert.equal(out.kind, "cancelled", JSON.stringify(out));
			assert.equal(hunts, 1);
			const again = await reviewLocal({ repo, base: "main", ai: true, models, adapters: { agy: okAgy } });
			assert.equal(again.kind, "done", JSON.stringify(again));
			assert.equal(hunts, 1, "the hunter's work from the cancelled run was reused");
		},
	);
	it("sits out a per-minute rate limit in the design review and retries the job", { timeout: 120_000 }, async () => {
		const side = join(root, "design-side");
		git("worktree", "add", "-q", "-b", "dmain", side, "main");
		const sideGit = (...args: string[]) =>
			execFileSync("git", ["-C", side, ...args], {
				stdio: "ignore",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "T",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "T",
					GIT_COMMITTER_EMAIL: "t@example.com",
				},
			});
		writeFileSync(join(side, ".bumblebee", "config.yml"), "{}\n");
		sideGit("commit", "-q", "-am", "design on");
		sideGit("checkout", "-q", "-b", "dfeat");
		mkdirSync(join(side, "src"), { recursive: true });
		writeFileSync(join(side, "src", "mul.ts"), "export const mul = (a: number, b: number) => a * b;\n");
		sideGit("add", ".");
		sideGit("commit", "-q", "-m", "add mul");
		git("worktree", "remove", "--force", side);
		const keys = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;
		const kept = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		for (const k of keys) delete process.env[k];
		let designCalls = 0;
		const agyAdapter: HarnessAdapter = {
			kind: "agy",
			tracksReads: true,
			checkReady: async () => ({ ok: true }),
			run: async (_rt, req) => {
				if (req.role === "design") {
					designCalls++;
					if (designCalls === 1) {
						return {
							status: "failed",
							failureKind: "rate_limit",
							detail: "429 Rate limit reached on tokens per min (TPM). Please try again in 1.5s.",
							retryAt: Date.now() + 1500,
						};
					}
					const payload = { summary: "Clean.", good: "Simple exported helper.", moves: [], hypotheses: [] };
					return {
						status: "done",
						data: req.schema.parse(payload),
						harness: "agy",
						model: "gemini-4-neon",
						tokens: 100,
						reads: [],
						tracksReads: true,
						calls: 1,
					};
				}
				return {
					status: "done",
					data: req.schema.parse({ findings: [] }),
					harness: "agy",
					model: "gemini-4-neon",
					tokens: 50,
					reads: [],
					tracksReads: true,
					calls: 1,
				};
			},
		};
		const opus = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-6" }] });
		opus.setResponses(
			Array.from({ length: 20 }, () =>
				fauxAssistantMessage(
					fauxToolCall("submit_result", { result: { summary: "Adds mul.", ledger: [], findings: [] } }),
					{ stopReason: "toolUse" },
				),
			),
		);
		const models = createModels();
		models.setProvider(opus.provider);
		try {
			const out = await reviewLocal({
				repo,
				base: "dmain",
				head: "dfeat",
				ai: true,
				models,
				adapters: { agy: agyAdapter },
			});
			assert.equal(out.kind, "done", JSON.stringify(out));
			assert.equal(designCalls, 2, "Holistic design session retried after cooldown (2 calls)");
			if (out.kind !== "done") return;
			assert.ok(
				!out.report.gaps.some((g) => /design/i.test(g.stage)),
				`no design gap: ${JSON.stringify(out.report.gaps)}`,
			);
		} finally {
			for (const k of keys)
				if (kept[k] === undefined) delete process.env[k];
				else process.env[k] = kept[k];
		}
	});

	it("snapshots uncommitted changes safely (ignores, secret/binary/nested guards, deterministic SHA, trusted base policy)", async () => {
		const wipRepo = join(root, "wip-repo");
		mkdirSync(wipRepo, { recursive: true });
		const wgit = (...args: string[]) =>
			execFileSync("git", ["-C", wipRepo, ...args], {
				encoding: "utf8",
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "T",
					GIT_AUTHOR_EMAIL: "t@example.com",
					GIT_COMMITTER_NAME: "T",
					GIT_COMMITTER_EMAIL: "t@example.com",
				},
			});
		wgit("init", "-q", "-b", "main");
		mkdirSync(join(wipRepo, "src"), { recursive: true });
		writeFileSync(join(wipRepo, ".gitignore"), "ignored.log\n");
		writeFileSync(join(wipRepo, "src", "base.ts"), "export const a = 1;\n");
		writeFileSync(join(wipRepo, "src", "remove.ts"), "export const old = 0;\n");
		wgit("add", ".");
		wgit("commit", "-q", "-m", "initial");

		// Commit `enabled: false` on a feature branch: uncommitted-only MUST still read trusted policy from `main`
		wgit("checkout", "-q", "-b", "feat-wip");
		mkdirSync(join(wipRepo, ".bumblebee"), { recursive: true });
		writeFileSync(join(wipRepo, ".bumblebee", "config.yml"), "enabled: false\n");
		writeFileSync(join(wipRepo, "src", "committed.ts"), "export const c = 2;\n");
		wgit("add", ".");
		wgit("commit", "-q", "-m", "feature commit");

		// Add local info/exclude
		writeFileSync(join(wipRepo, ".git", "info", "exclude"), "local-excluded.txt\n");

		// Dirty working tree: tracked modification, deletion, valid untracked, ignored, excluded, secret-named, binary, nested repo, symlink
		writeFileSync(join(wipRepo, "src", "base.ts"), "export const a = 42;\n");
		rmSync(join(wipRepo, "src", "remove.ts"));
		writeFileSync(join(wipRepo, "src", "untracked.ts"), "export const u = 99;\n");
		writeFileSync(join(wipRepo, "ignored.log"), "should stay ignored\n");
		writeFileSync(join(wipRepo, "local-excluded.txt"), "should stay excluded\n");
		writeFileSync(join(wipRepo, ".env.local"), "SECRET=supersecret\n");
		writeFileSync(join(wipRepo, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
		const nested = join(wipRepo, "nested-sub");
		mkdirSync(nested, { recursive: true });
		execFileSync("git", ["-C", nested, "init", "-q"], { stdio: "ignore" });
		writeFileSync(join(nested, "inner.txt"), "nested\n");
		symlinkSync("/etc/hosts", join(wipRepo, "sym-link"));

		const statusBefore = wgit("status", "--porcelain=v1", "--untracked-files=normal");

		// Reject explicit --head with WIP scope
		const badHead = await reviewLocal({ repo: wipRepo, base: "main", head: "main", scope: "working-tree", ai: false });
		assert.equal(badHead.kind, "failed");

		// 1. Branch + WIP (`base..WIP`)
		const out1 = await reviewLocal({ repo: wipRepo, base: "main", scope: "working-tree", ai: false });
		assert.equal(out1.kind, "done", JSON.stringify(out1));
		if (out1.kind !== "done") return;
		const r1 = out1.report;
		assert.equal(r1.scope, "working-tree");
		assert.ok(r1.includedUntracked?.includes("src/untracked.ts"), JSON.stringify(r1.includedUntracked));
		assert.ok(!r1.includedUntracked?.includes("ignored.log"));
		assert.ok(!r1.includedUntracked?.includes("local-excluded.txt"));
		assert.ok(!r1.includedUntracked?.includes(".env.local"));
		assert.ok(!r1.includedUntracked?.includes("blob.bin"));
		assert.ok(
			r1.skippedUntracked?.some((s) => s.includes(".env.local")),
			JSON.stringify(r1.skippedUntracked),
		);
		assert.ok(
			r1.skippedUntracked?.some((s) => s.includes("blob.bin")),
			JSON.stringify(r1.skippedUntracked),
		);
		assert.ok(
			r1.skippedUntracked?.some((s) => s.includes("nested-sub")),
			JSON.stringify(r1.skippedUntracked),
		);
		assert.equal(r1.blockingFindings?.length ?? 0, r1.gate.blocking.length);

		// Target repo git status must be 100% untouched
		const statusAfter = wgit("status", "--porcelain=v1", "--untracked-files=normal");
		assert.equal(statusAfter, statusBefore);

		// Repeated snapshot on identical working tree yields the exact same deterministic headSha
		const out2 = await reviewLocal({ repo: wipRepo, base: "main", scope: "working-tree", ai: false });
		assert.equal(out2.kind, "done");
		if (out2.kind === "done") assert.equal(out2.report.head.sha, r1.head.sha);

		// 2. Uncommitted-only (`HEAD..WIP`) still reads trusted policy from `main` (so NOT disabled by feat-wip's enabled: false!)
		const uncomm = await reviewLocal({ repo: wipRepo, scope: "uncommitted-only", ai: false });
		assert.equal(uncomm.kind, "done", `expected done (policy from main), got ${JSON.stringify(uncomm)}`);
		if (uncomm.kind === "done") {
			assert.equal(uncomm.report.scope, "uncommitted-only");
			assert.ok(uncomm.report.files >= 3, `expected modified+deleted+untracked files, got ${uncomm.report.files}`);
		}
	});

	it(
		"runs incremental delta review + recheck on subsequent commits, carries untouched findings, and honors --full",
		{ timeout: 60_000 },
		async () => {
			const incRoot = mkdtempSync(join(tmpdir(), "bb-inc-"));
			const incRepo = join(incRoot, "repo");
			const igit = (...args: string[]) =>
				execFileSync("git", ["-C", incRepo, ...args], {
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
			try {
				execFileSync("git", ["init", "-b", "main", incRepo], { stdio: "ignore" });
				mkdirSync(join(incRepo, ".bumblebee"), { recursive: true });
				writeFileSync(join(incRepo, ".bumblebee", "config.yml"), "checks: { design: false }\n");
				mkdirSync(join(incRepo, "src"), { recursive: true });
				writeFileSync(join(incRepo, "README.md"), "# inc\n");
				igit("add", ".");
				igit("commit", "-m", "init");
				igit("checkout", "-b", "feat/inc");
				for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) {
					writeFileSync(join(incRepo, "src", name), `export const ${name[0]} = 1;\n`);
				}
				igit("add", ".");
				igit("commit", "-m", "add four files");

				const rolesSeen: string[] = [];
				let round = 1;
				const makeAdapter = (kind: "agy" | "pi-claude-code"): HarnessAdapter => ({
					kind,
					tracksReads: false,
					checkReady: async () => ({ ok: true }),
					run: async (_rt, req) => {
						rolesSeen.push(req.role);
						const done = (data: unknown, reads: { path: string; start: number; end: number }[] = []) => ({
							status: "done" as const,
							data: data as never,
							harness: kind,
							model: kind === "agy" ? "gemini-4-neon" : "claude-opus-5-6",
							tokens: 10,
							reads,
							tracksReads: false,
							calls: 1,
						});
						if (req.role === "precision") {
							if (round === 1) {
								return done({
									findings: [
										{
											path: "src/a.ts",
											startLine: 1,
											endLine: 1,
											severity: "medium",
											category: "bug",
											title: "Bad value in a",
											body: "a should not be 1",
											existingCode: "export const a = 1;",
										},
										{
											path: "src/b.ts",
											startLine: 1,
											endLine: 1,
											severity: "medium",
											category: "bug",
											title: "Bad value in b",
											body: "b should not be 1",
											existingCode: "export const b = 1;",
										},
										{
											path: "src/d.ts",
											startLine: 1,
											endLine: 1,
											severity: "medium",
											category: "nit",
											title: "Minor note in d",
											body: "d could be renamed",
											existingCode: "export const d = 1;",
										},
									],
								});
							}
							return done({ findings: [] });
						}
						if (req.role === "hunt") return done({ summary: "ok", ledger: [], findings: [] });
						if (req.role === "verify") {
							return done(
								{
									checks: [
										{
											id: 1,
											status: "confirmed",
											reach: "normal",
											impact: "degraded",
											evidence: [{ path: "src/a.ts", startLine: 1, endLine: 1, quote: "export const a = 1;" }],
										},
										{
											id: 2,
											status: "confirmed",
											reach: "normal",
											impact: "degraded",
											evidence: [{ path: "src/b.ts", startLine: 1, endLine: 1, quote: "export const b = 1;" }],
										},
										{
											id: 3,
											status: "confirmed",
											reach: "normal",
											impact: "degraded",
											evidence: [{ path: "src/d.ts", startLine: 1, endLine: 1, quote: "export const d = 1;" }],
										},
									],
								},
								[
									{ path: "src/a.ts", start: 1, end: 1 },
									{ path: "src/b.ts", start: 1, end: 1 },
									{ path: "src/d.ts", start: 1, end: 1 },
								],
							);
						}
						if (req.role === "consolidate") {
							return done({
								groups: [
									{ ids: [1], keep: 1, inline: true, rank: 1 },
									{ ids: [2], keep: 2, inline: true, rank: 2 },
									{ ids: [3], keep: 3, inline: false, rank: 3 },
								],
							});
						}
						if (req.role === "recheck") {
							return done(
								{
									verdicts: [
										{
											id: 1,
											status: "fixed",
											evidence: [{ path: "src/a.ts", startLine: 1, endLine: 1, quote: "export const a = 2;" }],
										},
									],
								},
								[{ path: "src/a.ts", start: 1, end: 1 }],
							);
						}
						if (req.role === "plan_group") return done({ groups: [] });
						return done({});
					},
				});
				const adapters = { agy: makeAdapter("agy"), "pi-claude-code": makeAdapter("pi-claude-code") };
				const models = createModels();

				// Round 1: full review of 4 files
				const r1 = await reviewLocal({
					repo: incRepo,
					base: "main",
					ai: true,
					design: false,
					historySource: "cli",
					models,
					adapters,
				});
				assert.equal(r1.kind, "done", JSON.stringify(r1));
				if (r1.kind !== "done") return;
				assert.equal(r1.report.incremental, undefined);
				assert.equal(r1.report.aiCoverage.full, true, JSON.stringify(r1.report.aiCoverage));
				assert.equal(r1.report.fix.length, 2, JSON.stringify(r1.report.fix));
				// Internal checkpoint fields stay in `<id>.checkpoint.json`, never in the public JSON report
				const r1Json = JSON.parse(renderLocal(r1.report, "json")) as Record<string, unknown>;
				assert.equal("ledger" in r1Json, false);
				assert.equal("settingsDigest" in r1Json, false);
				assert.deepEqual(
					r1.report.worthFindings?.map((f) => f.path),
					["src/d.ts"],
					JSON.stringify(r1.report.worthFindings),
				);

				// Round 2: fix only src/a.ts (1/4 <= 50%) -> incremental + recheck marks a.ts fixed, carries b.ts forward
				round = 2;
				rolesSeen.length = 0;
				writeFileSync(join(incRepo, "src", "a.ts"), "export const a = 2;\n");
				igit("add", ".");
				igit("commit", "-m", "fix a");

				const r2 = await reviewLocal({
					repo: incRepo,
					base: "main",
					ai: true,
					design: false,
					historySource: "cli",
					models,
					adapters,
				});
				assert.equal(r2.kind, "done", JSON.stringify(r2));
				if (r2.kind !== "done") return;
				assert.ok(r2.report.incremental, "expected incremental metadata on round 2");
				assert.equal(r2.report.incremental.deltaFiles, 1);
				assert.equal(r2.report.incremental.totalFiles, 4);
				assert.equal(r2.report.incremental.rechecked, 1);
				assert.ok(rolesSeen.includes("recheck"), `expected recheck to run: ${rolesSeen.join(",")}`);
				assert.deepEqual(
					r2.report.fix.map((f) => f.path),
					["src/b.ts"],
				);
				assert.deepEqual(
					r2.report.worthFindings?.map((f) => f.path),
					["src/d.ts"],
				);
				assert.match(renderLocal(r2.report, "text"), /incremental \(1\/4 since/);

				// Round 3: explicit `full: true` skips incremental and recheck
				round = 3;
				rolesSeen.length = 0;
				writeFileSync(join(incRepo, "src", "c.ts"), "export const c = 2;\n");
				igit("add", ".");
				igit("commit", "-m", "touch c");

				const r3 = await reviewLocal({
					repo: incRepo,
					base: "main",
					ai: true,
					design: false,
					full: true,
					historySource: "cli",
					models,
					adapters,
				});
				assert.equal(r3.kind, "done", JSON.stringify(r3));
				if (r3.kind !== "done") return;
				assert.equal(r3.report.incremental, undefined);
				assert.ok(!rolesSeen.includes("recheck"), `full run must not call recheck: ${rolesSeen.join(",")}`);
				assert.equal(r3.report.fix.length, 0);
			} finally {
				rmSync(incRoot, { recursive: true, force: true });
			}
		},
	);
});
