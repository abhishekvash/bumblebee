import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { must } from "../src/core/must.ts";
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
									name: "ocr",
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
			assert.match(gapped, /Time: 65m of AI review \(ocr 0–34m · verify 34–55m\); 4m paused for rate limits/);
			assert.match(
				gapped,
				/Verifier: 142 claim\(s\) in 19 chunk\(s\), 2 rerun; 3 confirmation\(s\) and 1 refutation\(s\) left unverified/,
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
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
			const seen: string[] = [];
			/** The tools offered so far: system messages add and remove them. */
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
				if (names.includes("submit_hunt"))
					return fauxAssistantMessage(
						fauxToolCall("submit_hunt", {
							summary: "Adds a sum helper.",
							ledger: [{ item: "sum", kind: "symbol", invariant: "returns a + b", holds: "yes" }],
							findings: [],
						}),
						{ stopReason: "toolUse" },
					);
				return fauxAssistantMessage("nothing to do");
			};
			faux.setResponses(Array.from({ length: 20 }, () => (ctx) => respond(toolsOf(ctx.messages))));
			const models = createModels();
			models.setProvider(faux.provider);
			const snaps: ProgressSnapshot[] = [];
			const out = await reviewLocal({ repo, base: "main", ai: true, models, onSnapshot: (x) => snaps.push(x) });
			assert.equal(out.kind, "done", JSON.stringify(out));
			if (out.kind !== "done") return;
			const r = out.report;
			// live progress: the hunter's one unit was planned and settled, OCR ran (and failed), and it ended
			const last = snaps.at(-1);
			assert.ok(last?.finished, "the last snapshot is the finished one");
			const hunt = last.stages.find((x) => x.name === "hunt");
			assert.deepEqual(hunt && { state: hunt.state, total: hunt.total, settled: hunt.settled, failed: hunt.failed }, {
				state: "done",
				total: 1,
				settled: 1,
				failed: 0,
			});
			assert.equal(last.stages.find((x) => x.name === "ocr")?.failed, 1);
			assert.ok(
				snaps.some((x) => x.stages.some((st) => st.name === "hunt" && st.state === "running")),
				"the hunter was seen running",
			);
			assert.ok(
				seen.some((s) => s.includes("submit_hunt")),
				`the hunter ran: ${seen.join(" | ")}`,
			);
			assert.equal(r.ai.status, "done", JSON.stringify(r.ai));
			assert.ok(r.ai.models.includes("claude-code/claude-opus-5-5"), JSON.stringify(r.ai.models));
			assert.equal(r.inline.length, 0);
			// OCR is stubbed out, so the review is not full and says which stage missed what
			assert.equal(r.aiCoverage.full, false);
			assert.ok(
				r.gaps.some((g) => /OCR/i.test(g.stage)),
				JSON.stringify(r.gaps),
			);
		},
	);
	it(
		"stops with a note when a model is rate-limited, cleans up, and the next run picks up what it finished",
		{ timeout: 90_000 },
		async () => {
			// OCR reports its usage limit this time
			stub("ocr", 'echo "Error: usage limit reached for this model" >&2\nexit 1');
			let hunts = 0;
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
			// the hunter submits (and is counted); anything else just answers
			faux.setResponses(
				Array.from({ length: 40 }, () => (ctx) => {
					const offered = (ctx.messages as { role?: string; toolsAdded?: { name: string }[] }[]).some(
						(m) => m.role === "system" && (m.toolsAdded ?? []).some((t) => t.name === "submit_hunt"),
					);
					if (!offered) return fauxAssistantMessage("ok");
					hunts++;
					return fauxAssistantMessage(
						fauxToolCall("submit_hunt", { summary: "Adds a sum helper.", ledger: [], findings: [] }),
						{ stopReason: "toolUse" },
					);
				}),
			);
			const models = createModels();
			models.setProvider(faux.provider);
			const runs = join(root, "data", "local-runs");
			try {
				const out = await reviewLocal({ repo, base: "main", ai: true, models });
				assert.equal(out.kind, "unavailable", JSON.stringify(out));
				if (out.kind !== "unavailable") return;
				assert.match(out.note, /^ocr\/\S+ hit its usage limit; retrying after ~/);
				assert.equal(out.gaveUp, false);
				assert.ok((out.retryAt ?? 0) > Date.now());
				assert.deepEqual(readdirSync(join(root, "data", "worktrees")), [], "the stopped run cleaned up");
				assert.equal(hunts, 1, "the hunter finished before the run stopped");
				assert.equal(readdirSync(runs).length, 1, "the stopped run kept its finished work");

				// OCR is back (failing without a limit): the next run of the same review doesn't hunt again
				stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
				const lines: string[] = [];
				const again = await reviewLocal({ repo, base: "main", ai: true, models, onProgress: (l) => lines.push(l) });
				assert.equal(again.kind, "done", JSON.stringify(again));
				assert.equal(hunts, 1, "the hunter's finished unit was reused");
				assert.ok(
					lines.some((l) => /picking up where the last run of this review stopped/.test(l)),
					lines.join("\n"),
				);
				assert.deepEqual(readdirSync(runs), [], "a finished review drops what was kept");
			} finally {
				stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
			}
		},
	);
	it(
		"resumes OCR's unfinished session on the next run of a stopped review: same worktree, --resume",
		{ timeout: 90_000 },
		async () => {
			const state = join(root, "ocr-state.json");
			const calls = join(root, "ocr-calls.log");
			const ok = join(root, "ocr-ok");
			rmSync(state, { force: true });
			writeFileSync(calls, "");
			// `session list` shows the session the last review call left (unfinished); a review call records its argv and
			// stops on a usage limit, until `ok` exists (then it fails plainly); the preview just fails
			stub(
				"ocr",
				[
					`if [ "$1" = "session" ]; then cat "${state}" 2>/dev/null || echo '[]'; exit 0; fi`,
					// anything but a review (auth status, the preview) just fails
					'if [ "$1" != "review" ] || [ "$2" = "--preview" ]; then echo "ocr: stubbed out" >&2; exit 1; fi',
					`echo "$*" >> "${calls}"`,
					"from=; to=; model=",
					'while [ "$#" -gt 0 ]; do case "$1" in --from) from=$2; shift;; --to) to=$2; shift;; --model) model=$2; shift;; esac; shift; done',
					`printf '[{"session_id":"s1","diff_from":"%s","diff_to":"%s","model":"%s","completed_files":3,"end_time":"0001-01-01T00:00:00Z","aborted":true}]' "$from" "$to" "$model" > "${state}"`,
					`if [ -f "${ok}" ]; then echo "ocr: stubbed out" >&2; exit 1; fi`,
					'echo "Error: usage limit reached for this model" >&2',
					"exit 1",
				].join("\n"),
			);
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
			faux.setResponses(Array.from({ length: 40 }, () => fauxAssistantMessage("ok")));
			const models = createModels();
			models.setProvider(faux.provider);
			try {
				const first = await reviewLocal({ repo, base: "main", ai: true, models });
				assert.equal(first.kind, "unavailable", JSON.stringify(first));
				writeFileSync(ok, "");
				const second = await reviewLocal({ repo, base: "main", ai: true, models });
				assert.equal(second.kind, "done", JSON.stringify(second));
				const reviews = readFileSync(calls, "utf8").trim().split("\n");
				const repoOf = (line: string) => /--repo (\S+)/.exec(line)?.[1];
				assert.ok(reviews.length >= 2, reviews.join("\n"));
				const firstCall = must(reviews[0]);
				const resumed = reviews.slice(1).find((l) => l.includes("--resume s1"));
				assert.ok(!firstCall.includes("--resume"), firstCall);
				assert.ok(resumed, `the next run resumed OCR's session:\n${reviews.join("\n")}`);
				assert.equal(repoOf(resumed), repoOf(firstCall), "at the same worktree path");
				// finished: the next run of it is a new review (no record left to resume from)
				assert.deepEqual(readdirSync(join(root, "data", "local-runs")), []);
			} finally {
				rmSync(ok, { force: true });
				stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
			}
		},
	);
	it(
		"keeps what it finished when it's cancelled while waiting for a model (--wait), for the next run",
		{ timeout: 90_000 },
		async () => {
			stub("ocr", 'echo "Error: usage limit reached for this model" >&2\nexit 1');
			let hunts = 0;
			const faux = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
			faux.setResponses(
				Array.from({ length: 40 }, () => (ctx) => {
					const offered = (ctx.messages as { role?: string; toolsAdded?: { name: string }[] }[]).some(
						(m) => m.role === "system" && (m.toolsAdded ?? []).some((t) => t.name === "submit_hunt"),
					);
					if (!offered) return fauxAssistantMessage("ok");
					hunts++;
					return fauxAssistantMessage(
						fauxToolCall("submit_hunt", { summary: "Adds a sum helper.", ledger: [], findings: [] }),
						{ stopReason: "toolUse" },
					);
				}),
			);
			const models = createModels();
			models.setProvider(faux.provider);
			try {
				const stop = new AbortController();
				const out = await reviewLocal({
					repo,
					base: "main",
					ai: true,
					wait: true,
					models,
					signal: stop.signal,
					// cancelled as soon as it starts waiting for OCR's limit
					onProgress: (l) => {
						if (/waiting \(until/.test(l)) stop.abort();
					},
				});
				assert.equal(out.kind, "cancelled", JSON.stringify(out));
				assert.equal(hunts, 1);
				stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
				const again = await reviewLocal({ repo, base: "main", ai: true, models });
				assert.equal(again.kind, "done", JSON.stringify(again));
				assert.equal(hunts, 1, "the hunter's work from the cancelled run was reused");
			} finally {
				stub("ocr", 'echo "ocr: stubbed out" >&2\nexit 1');
			}
		},
	);
	it("sits out a per-minute rate limit in the design review and retries the job", { timeout: 120_000 }, async () => {
		// a base with the design review on, and a branch on it (the suite's own base turns design off)
		// (built in a worktree of its own: the suite's checkout has an uncommitted edit)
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
		// no Typesafe triage (tier full) and no embeddings (the index is degraded): nothing leaves the machine
		const keys = ["TYPESAFE_API_KEY", "OPENAI_API_KEY", "OPENAI_RESPONSES_API_KEY", "BB_OPENAI_MODE"] as const;
		const kept = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		for (const k of keys) delete process.env[k];
		process.env.BB_DESIGN_PROVIDER = "openai-codex";
		const offered = (ctx: { messages: readonly unknown[] }, tool: string) =>
			(ctx.messages as { role?: string; toolsAdded?: { name: string }[] }[]).some(
				(m) => m.role === "system" && (m.toolsAdded ?? []).some((t) => t.name === tool),
			);
		let designCalls = 0;
		const sol = fauxProvider({ provider: "openai-codex", models: [{ id: "gpt-6.2-sol" }] });
		sol.setResponses(
			Array.from({ length: 20 }, () => (ctx) => {
				if (!offered(ctx, "submit_design")) return fauxAssistantMessage("ok");
				designCalls++;
				// the first design turn hits OpenAI's per-minute cap (which mentions billing: not a billing stop)
				if (designCalls === 1)
					return fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage:
							"Rate limit reached for gpt-6.2-sol on tokens per min (TPM): Limit 1000000, Used 968765, Requested 63107. Please try again in 1.913s. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing.",
					});
				return fauxAssistantMessage(
					fauxToolCall("submit_design", { report: "Clean: nothing to restructure.", findings: [] }),
					{ stopReason: "toolUse" },
				);
			}),
		);
		const opus = fauxProvider({ provider: "claude-code", models: [{ id: "claude-opus-5-5" }] });
		opus.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("ok")));
		const models = createModels();
		models.setProvider(sol.provider);
		models.setProvider(opus.provider);
		try {
			const out = await reviewLocal({ repo, base: "dmain", head: "dfeat", ai: true, models });
			assert.equal(out.kind, "done", JSON.stringify(out));
			assert.equal(designCalls, 2, "the rate-limited design job ran again after the cooldown");
			if (out.kind !== "done") return;
			assert.ok(
				!out.report.gaps.some((g) => /design/i.test(g.stage)),
				`no design gap: ${JSON.stringify(out.report.gaps)}`,
			);
		} finally {
			for (const k of keys)
				if (kept[k] === undefined) delete process.env[k];
				else process.env[k] = kept[k];
			delete process.env.BB_DESIGN_PROVIDER;
		}
	});
});
