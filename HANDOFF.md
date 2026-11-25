# Bumblebee: handoff (2026-11-22)

Read this first when picking the work up again. Ops: `docs/setup.md`, `docs/scanners.md`, `docs/checks.md`.

## State
- Everything is on `main`. Round 3, round 4, and the codebase cleanup/reorganization are complete.
- Typecheck, lint, and tests (`pnpm check && pnpm test`) are clean (`node --test "tests/**/*.test.ts"`).
- Scanners, OCR, ast-grep, rg and jev.py run as the low-privilege `bbtool` user in the container, through the setuid
  helper `bb-runas` (`deploy/bb-runas.c`, `src/tooluser.ts`, `docs/setup.md` "Tool user"). The server checks at startup
  that bbtool can't read secrets, and refuses to start otherwise. Unset `BB_TOOL_RUNAS` (dev/macOS) = tools run as you.
- Remaining rollout step: create the GitHub App, deploy (4 vCPU / 8 GB / 80 GB), pilot advisory-only on 1–2 monorepo
  services for ~2 weeks, measure fixed vs dismissed comments, then make the Bumblebee check required in branch protection.

## Codebase layout (`src/`)
- `core/` — zero-dependency leaf primitives (`finding.ts`, `pr-key.ts`, `redact.ts`).
- `config/` — Zod server env config (`env.ts`), lazy per-call tunables (`tunables.ts`), and base-branch repo config (`repo-config.ts`).
- `index/` — git tree blob batching (`blobs.ts`), static import graph + on-disk SHA cache (`imports.ts`), and OpenAI embeddings snapshot (`embed.ts`).
- `atlas/` — Atlas Phase 1 living product map (`schema.ts`, `store.ts`, `bundle.ts`, `search.ts`, `query.ts`, `editor.ts`, `mcp.ts`). See `docs/atlas.md`.
- `agents/` — generic durable subagent runtime (`subagent.ts`, `tools.ts`, `codemode.ts`, `prompts.ts`); zero imports from `review/`.
- `models/` — provider setup, rate-limit admission, credential store, and forced-review concurrency cap.
- `scanners/` — blocking security scanners (`betterleaks`, `osv`, `opengrep`), advisory scanners (`zizmor`, opt-in `actionlint`), versioned policy, and circuit breaker.
- `github/` — App auth, Octokit `GitHubPort`, diff anchoring (`diff.ts`), webhook normalization/routes (`events.ts`, `webhooks.ts`), idempotent `Publisher` (`outbox.ts`), rolling learnings PR (`learnings.ts`), and periodic reconciliation (`reconcile.ts`).
- `review/` — planning (`plan.ts`, `areas.ts`, `diff-budget.ts`, `interfaces.ts`, `coverage.ts`), review stages (`pipeline.ts`, `funnel.ts`, `ocr-review.ts`, `hunt.ts`, `verify.ts`, `consolidate.ts`, `evidence.ts`, `checks.ts`, `design/`), pure judgment (`gate.ts`, `aggregate.ts`, `ledger.ts`), and Markdown rendering (`markers.ts`, `suggestion.ts`, `render.ts`).
- `durable/` — `pi-durable` document schemas (`docs.ts`), shared `AnyRuntime`/`commitValue` (`util.ts`), leaf slot/queue table (`slots.ts`), harness factory (`harness.ts`), event router (`router.ts`), and tasks (`tasks/{review,reply,reply-tools,reconcile}.ts`).
- `admin/` — Unix socket admin & OAuth login protocols.
- `local/` — local branch review with nothing GitHub-related (`review.ts`: `reviewLocal`, the `bb.localReview` task; `preflight.ts`; `render.ts`).
- Top-level: `main.ts`, `server.ts`, `cli.ts` (`review`, `status`, `refresh-osv`, `login`), `cli-preamble.ts`, `runtime.ts`, `log.ts`, `tooluser.ts`.
- Shared by the GitHub task and the local CLI: `review/stages.ts` (`runStages`: the AI funnel's orchestration and size
  policy), `review/assess.ts` (`assess(...).settle(...)`: gate, placed findings, ledger, Merge Confidence),
  `review/pipeline.ts` `prepare({ source })` (a PR or a local branch), `durable/unavailable.ts` (what every task does
  when a model is rate-limited: wait, or stop and say until when; a PR review requeues itself via `bb.review.requeue`,
  gated by `PrState.requeue`'s token), `durable/carry.ts` (what a stopped review hands its re-review: stages, finished
  subagent runs by content-hashed key, OCR's result; only for the same head, delta, config and scope).

## Pipeline: the funnel (`src/review/funnel.ts`)
Stage 1, in parallel:
- scanners: betterleaks, osv and opengrep can block; zizmor is advisory; actionlint is opt-in. General lint and type
  checking stay in the repo's own CI.
- native OCR review on Sol 6.2 high (`src/review/ocr-review.ts`);
- per-repo focused checks (`src/review/checks.ts`);
- design review on Sol 6.2 high (`src/review/design/`);
- the Opus "hunter", an independent review, one conversation per plan unit (`src/review/hunt.ts`).

Stage 2: the Opus verifier (`src/review/verify.ts`). Checks claims in chunks of ~8. A finding can only be refuted by
quoting code that was actually read and relates to the finding. Severity is computed as reach × impact.

Stage 3: Opus consolidation (`src/review/consolidate.ts`). Merges duplicates, decides inline vs summary, and ranks.
It cannot delete findings. Confirmed high/critical and focused-check findings always go inline.

Blocking scanner findings bypass stages 2 and 3. Every PR is split once into a review plan (`src/review/plan.ts`):
units of at most 100k diff characters; generated and lock files are skipped; no diff is truncated silently. PRs above
8 units get no AI review unless forced (`@bumblebee review --force` or `bumblebee:force-review` label; writers only).
Files neither the hunter nor OCR read are carried into `PrState.unreadPaths` and read whole from the merge base on the
next incremental review.

## Models (`src/models/index.ts`)
- Opus 5.5 via vendored `vendor/pi-claude-code` (Claude Code CLI): verifier (medium), hunter (high), consolidation, replies.
- Sol 6.2 high: OCR and design review.
- Sol 6.1 high: focused checks.
- Routes for Sol:
  - ChatGPT login: OCR sets `OCR_LLM_EXTRA_HEADERS` (`session-id={ocr_session_key}`) for prompt caching.
  - API key: `BB_OCR_HOME` + `OPENAI_RESPONSES_API_KEY`, and `BB_DESIGN_PROVIDER=openai`.

## Open items
- Atlas Phase 2: wire `AtlasQueryService.forPaths` into Bumblebee's PR review funnel (Hunter, Verifier, Design, Narrator) once MCP/laptop-bootstrap quality is validated.
- Lower-value leftovers: redact secrets in reviewer *inputs*, persist rate-limit cooldowns across restarts, router
  snapshot ordering fence.
- Deploy, pilot advisory-only on 1–2 monorepo services, then require the Bumblebee check in branch protection.

## How we review changes now
No more Bumblebee self-review runs (cost, rate limits). Changes are reviewed by a separate Opus agent reading the diff
and the code. Worker agents (audits, fixers, reviewers) run as Orca workers (`orca orchestration worker-start`), never
pi subagents or ad-hoc CLI runs.

## Gotchas
- `.tools/` holds the macOS scanner binaries for local runs (`BB_TOOLS_DIR=$PWD/.tools`, gitignored).
- `vendor/pi-claude-code/dist` is gitignored. Build it with `pnpm build:vendor`, or Opus falls back to the API route.
- `spikes/durable-toy/` is the executable `pi-durable` crash-semantics canary (`pnpm spike:durable`);
  `spikes/m7/calibrate.ts` calibrates `jev.ts` against `jev.py`.
- Listing `src/review/design/jev.py` in `.bumblebee/config.yml` `exclude` avoids vendored-code noise if self-reviewed.
