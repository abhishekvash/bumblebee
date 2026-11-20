# Bumblebee: session handoff (2026-11-20)

Read this first after a context reset. Plan: `PLAN.md` (approved, v5+). Spike findings: `spikes/*/FINDINGS.md`.
Eval: `eval/RESULTS.md`. Ops: `docs/setup.md`, `docs/scanners.md`, `docs/checks.md`.

## Status
- Plan steps 1–19 are done **except step 13** (make the check required in branch protection). It's blocked on (a) the GitHub App,
  which the user creates in a browser, and (b) a pilot showing acceptable quality. Don't mark 13 done.
- 15+ commits on `main` in this repo. Container image builds on **Podman** (`podman build -t bumblebee:local .`), and every scanner
  is pinned and verified by sha256. The Podman VM may still be running (`podman machine stop`).

## Model roles (user decision; `src/models/index.ts`)
- **Opus 5.5, medium** (`claude-code/claude-opus-5-5` via the vendored pi-claude-code; API-key `anthropic` only as a
  spend-capped stand-in for the same model): main review (whole-PR pass), design review, lead (cross-file), replies.
- **Sol 6.1, high** (`openai-codex/gpt-6.1-sol`; `openai` API key as the same-model stand-in): OCR-driven batch
  reviewers and focused checks.
- **No cross-model fallback.** When rate-limited, work waits: in-process ≤2 min, otherwise `RetryLater` turns into a durable `sleepUntil`
  in `guarded()` (review.ts). Overrides: `BB_OPUS_MODEL`, `BB_SOL_MODEL`.
- Opus main and Sol batches both run on every PR. Findings merge, and AI-vs-AI duplicates within ±2 lines keep one (Opus preferred),
  marked "Opus + Sol agree" (`aggregate.ts`).
- There is NO LLM "managing agent": orchestration is durable code. The user wanted the orchestrator/conversational agent on Opus;
  that maps to main + lead + reply = Opus.

## In flight
1. **Head-to-head eval running** in the background: `node eval/compare.ts --out eval/results/compare-known.json`
   (log `/tmp/bb-compare.log`). 10 cases from `eval/cases/known.json` (built by `eval/build-known.ts`): cat.log bot findings,
   bare-minimum-theory (CodeRabbit PR#38, Macroscope PR#39, OCR's own earlier sessions fixed in 0d86b4f), and moada-admin's
   7 security-review findings at 9dd8c39. 33 known issues, 16 confirmed. Compares Bumblebee (Opus main + Sol batches) with native
   `ocr review` (chatgpt provider, gpt-6.1-sol; user logged OCR in). After 4/10 cases: Bumblebee 1 hit, OCR 1 hit; Bumblebee is
   2–4× slower (Opus via the claude -p CLI restarts per tool turn). When done: summarize, append to `eval/RESULTS.md`, commit.
2. **Next task (user approved): code mode.** Add pi-durable's `createCodemodeExtension` (`@earendil-works/pi-durable/codemode`
   plus `CodemodeSandbox` from `@earendil-works/pi-codemode`, installed 1.5.2) to the reviewer tools, so a reviewer batches
   read_file/grep/list_files into one script per model turn. Keep `report_findings` direct. Register the extension in
   `openHarness` (server.ts), like ReviewerTools. Then A/B on `eval/cases/known.json` (or a subset): turns, time, recall, with and
   without. Check that the claude-code relay passes the codemode tool through. Don't change anything while the compare run is in
   progress (wait for it to finish first).
3. Afterwards, ideas to speed up Opus: give the main reviewer more context up front (fewer turns); raise pi-claude-code's 2-warm-process
   cap in `vendor/pi-claude-code`; or Opus via an API key (Max/Team monthly API credits).

## Eval so far (`eval/RESULTS.md`)
- Mined golden set (40 bug-introducing commits, profound-* repos), Sol-era prompt: recall 0.15, 0.75 findings/case, ~$0.08, ~31 s.
  A "hunt harder" prompt was worse (reverted). Lead pass +0.05 recall at +70% cost → opt-in `lead: true`.
- OCR's published AACR-Bench: native OCR 11.7–20% recall; Claude Code alone 28.9% at 7% precision; Codex CLI 4.9%.

## Gotchas learned
- Tool extensions (ReviewerTools, ReplyTools, DesignTools) MUST be installed in the registry, or the model answers in prose
  and returns 0 findings. A subagent that never calls `report_findings` is now treated as failed, not clean.
- Don't put non-JSON (classes, Sets) in pi-durable docs. The review work product is stored as a JSON string (`bb.reviewWork`).
- `runtime.commit` callbacks must return a task state; use `commitValue()` (durable/util.ts) to get values out.
- `kick()` must keep a PR waiting in the queue while its old review is still being aborted.
- Biome reformatting can break later text-replace edits. Re-grep before assuming an edit landed.
- Dev tools read `~/.pi/agent/auth.json` in place (`BB_CREDENTIALS`); never copy credentials.
- `.tools/` holds macOS scanner binaries for local runs (`BB_TOOLS_DIR=$PWD/.tools`).
- Fake secret fixtures in `bumblebee-sandbox` trigger GitGuardian. The user marks them as tests; use non-matching fixtures in future.

## Keys / access (env, not in repo)
`OPENAI_API_KEY` (embeddings; works), `TYPESAFE_API_KEY` (Jev; works), Codex + Claude Code logins, `gh` (abhishekvash),
`ocr auth` (chatgpt). Sandbox repo: `abhishekvash/bumblebee-sandbox` (PRs #1–#7; #6 = learnings PR).

## User preferences
Concise answers; plain language in decision questions. Prefers OCR-style precision but wants better recall. Wants to pilot before
requiring the check. VM sizing given: 4 vCPU / 8 GB / 80 GB SSD.
