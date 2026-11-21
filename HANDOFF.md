# Bumblebee: handoff (2026-11-21)

Read this first when picking the work up again. Plan: `PLAN.md` (approved). Round 4: `plans/r4-review-plan.md`.
Ops: `docs/setup.md`, `docs/scanners.md`, `docs/checks.md`.

## State
- Everything is on `main`. Round-3 worker branches (`abhishekvash/r3-fixes`, `abhishekvash/r3-product`) are merged. Typecheck (`npx tsc --noEmit`) and lint
  (`npx biome check src`) are clean.
- Scanners, OCR, ast-grep, rg and jev.py run as the low-privilege `bbtool` user in the container, through the setuid
  helper `bb-runas` (`deploy/bb-runas.c`, `src/tooluser.ts`, docs/setup.md "Tool user"). The server checks at startup
  that bbtool can't read secrets, and refuses to start otherwise. Unset `BB_TOOL_RUNAS` (dev/macOS) = tools run as you.
  Verified in a Podman build: the six scanners run as bbtool and find the planted problems, the self-check catches a
  readable key, a non-setuid helper and `no-new-privileges`, and timeouts/cancels leave no orphans.
- Plan steps 1–19 are done except **step 13** (make the Bumblebee check required in branch protection). It waits on a
  GitHub App, a server, and a pilot showing good numbers.
- The sandbox repo `abhishekvash/bumblebee-sandbox` still exists. The Podman VM may still be running
  (`podman machine stop`).

## Pipeline: the funnel, which is the default (`pipeline: funnel`)
Stage 1, in parallel:
- scanners: betterleaks, osv and opengrep can block. zizmor is advisory, actionlint is opt-in. (fallow, ruff and
  hadolint were removed: no actionable findings in any run.) General lint and type checking stay in the repo's own CI.
- native OCR review on Sol 6.2 high;
- per-repo focused checks;
- design review on Sol 6.2 high, one reviewer per area on big PRs;
- the Opus "hunter", an independent review, one per area on big PRs.

Stage 2: the Opus verifier. It checks claims in chunks of about 8. A finding can only be refuted by quoting code that
was actually read and is related to the finding. Severity is computed as reach × impact.

Stage 3: Opus consolidation. It merges duplicates, decides inline vs summary, and ranks. It cannot delete findings.
Confirmed high and critical findings, and focused-check findings, always go inline. `maxInline` is optional.

Blocking scanner findings bypass stages 2 and 3. Every PR is split once into a review plan (round 4, below): units of
at most 100k diff characters; generated and lock files are skipped. No diff is truncated silently. PRs with several
independent concerns get a nudge to stack, and PRs above 8 units get no AI review unless forced. Stacked PRs read their config from the default branch.

## Models (`src/models/index.ts`)
- Opus 5.5 via the vendored pi-claude-code (Claude Code CLI): verifier (medium), hunter (high), consolidation, replies.
- Sol 6.2 high: OCR and design review.
- Routes for Sol:
  - ChatGPT login: OCR needs `session-id={ocr_session_key}` (Bumblebee sets `OCR_LLM_EXTRA_HEADERS`). Without it the
    ChatGPT route caches about 12% instead of about 89% (OCR issue #1845, unmerged PR #1944).
  - API key: `BB_OCR_HOME=<dir with an openai-responses OCR config>` plus `OPENAI_RESPONSES_API_KEY`, and
    `BB_DESIGN_PROVIDER=openai`. The API route defaults OCR to 2 groups at a time (1M TPM limit). Bumblebee honours
    OpenAI's "try again in Ns" on rate limits.
- Astra 6.2 was tested on PR #38: 7/9 known issues, same as Sol, but a different 7, at about $13. Not used by default.

## Past evaluations (deleted in round 4)
Eval results, the eval harness and the self-review reports (run 1, run 2, the fixer reports, the product audit, the
round-3 and round-4 plan reviews) were deleted in round 4; they are in git history before the commit "Retire legacy
pipeline and evals" (e.g. `git show <that commit>^:eval/RESULTS.md`). Highlights: PR #38, Sol 6.2 high found 7/9
known issues and the funnel kept 7/7 visible; monorepo #1759, 6/8 of the human reviewer's comments; the second
self-review of this repo (8 areas) took 74 min and cost about $27 list price. Quality is now judged on the pilot.

## Round 4: one review plan per PR (branch `abhishekvash/r4-review-plan`, not merged)
Plan and decisions: `plans/r4-review-plan.md` (reviewed by Fable and Muse; the user approved it with six decisions).
- The PR is split once, in `prepare`, into a review plan (`src/review/plan.ts`): units of at most 100k characters of
  diff, packed by import links and directories, no area cap. Renames are diffed with their old path. A changed file in
  no unit fails the review loudly. OCR, the hunter (one conversation per unit, with an interface slice), design and LLM
  checks (both packing several units per conversation) read through it; verifier, consolidator, gate and render stay
  whole-PR.
- Coverage is one check (`src/review/coverage.ts`): every unit read by every stage that should read it; OCR per file
  from `ocr review --preview` and its run manifest. Files no reviewer read are carried into the next incremental review
  (`PrState.unreadPaths`) and read whole from the merge base by the hunter, even when that push touches them again
  (OCR's delta-range read doesn't count for them), so `lastReviewedSha` always advances.
- Size policy (user decision): note above 3 units, no AI review above 8 unless forced (`@bumblebee review --force` for
  that commit, or the `bumblebee:force-review` label while it stays; writers only). A forced review takes one Opus slot.
  Full cost: 3 units ~36 min / ~$10, 8 units ~75 min / ~$27, forced 40 units ~12 h / ~$135. This repo as one PR is
  9 units.
- The consolidator splits by area above 600k characters of findings (only forced reviews reach it).
- The legacy pipeline, the lead pass, OCR delegate mode, the atlas context section and `eval/` were deleted.

## Open items
0. **Round 3 (2026-11-21): done and merged.** Product audit (in git history) →
   17 code fixes (`plans/r3-fixes.md`, reviewed: `r3-fixes-review.md`), product changes (`plans/r3-product.md`,
   reviewed twice: `r3-product-review.md`, `r3-product-review2.md`). fallow, ruff and hadolint removed (0 actionable
   findings in every run). Rule from the user: filtering findings is fine; not reading part of the change because of
   a size limit is not, so diffs are split (`splitDiff`), never cut, and anything unread is named in the summary.
   The next round, one review plan per PR, is round 4 (above).
1. **Second self-review triage: done** (2026-11-21). Fixed every real inline finding and the mediums that touch
   security, the gate, durability and publishing (see `git log` from "Publishing/replies" onward). The rest of the
   ~112 confirmed mediums and ~83 lows (performance, edge cases, prompt wording) are not done; they're in git history
   (`run2-review.md`, under "Worth a look").
   - `@bumblebee atlas` is disabled ("pages aren't available yet") until the page builder exists.
   - Grouped AI threads: a reply names which finding it's about; the thread resolves only when all are closed.
2. Lower-value leftovers from the fixer reports:
   - redact secrets in reviewer *inputs*;
   - persist rate-limit cooldowns across restarts;
   - router snapshot ordering fence;
3. Then: create the GitHub App, deploy (4 vCPU / 8 GB / 80 GB), pilot advisory-only on 1–2 monorepo services for
   about 2 weeks, measure fixed vs dismissed comments, then step 13.
- Dropped: a fail-safe for two PRs sharing one head commit (decided not needed).
- Later, maybe: network isolation for tools (bubblewrap/nsjail); scanners run offline already, OCR needs the network.

## How we review changes now
No more Bumblebee self-review runs (cost, rate limits). Changes are reviewed by a separate Opus agent reading the diff
and the code. Worker agents (audits, fixers, reviewers) always run as Orca workers (`orca orchestration worker-start`),
never pi subagents or ad-hoc CLI runs.

The product audit of the review output (verdicts for every backlog item, ranked product recommendations, a validated
fix list of 17 items) is in git history.

## Review output (round 3 product changes, `plans/r3-product.md`)
- Sticky summary: merge gate line (covers blocking scanners and checks only; AI is advisory), warnings, a count line,
  then **Fix before merge** (live inline comments, would-be-inline findings, blocking findings, with links). Then
  **Worth a look** (collapsed; confirmed medium+ and hunter rows, grouped by file, ≤25), Design (one folded line per
  finding), Fixed/Possibly fixed, Scanners (blocking vs advisory), and the folded "How this review ran".
- The check run holds the rest: list overflow, confirmed lows, unverified claims, linter rows, claims the verifier
  never titled ("Sol said: …"), and refuted claims with the reason in words. Lists are cut only between rows.
- One inline thread per finding (only consolidator merges share one). A suggestion is one-click only when
  `review/suggestion.ts` says it fits the lines; otherwise it shows as a plain "Possible fix" block.
- Verifier/hunter: existing vendored, unused, legacy and dev-only code the PR isn't about is `unusual` reach (the
  PR's own new code, public API, framework-dispatched handlers and flagged features never are); a gate bypass is
  `security`; `degraded × specific` is low. Hunter evidence reaches the consolidator like verified OCR.
- Input coverage: no reviewer's diff is cut any more. `splitDiff` (review/diff-budget.ts) splits a diff that doesn't
  fit a prompt at files, hunks, then lines, and the hunter, design, LLM focused checks (also every ast-grep match, in
  batches of 200) ran one conversation per part (round 4 replaced this with one review plan per PR). Anything still not read (a failed stage, part
  or chunk, unanswered claims) is named in the summary's "Not fully reviewed" warning. At this repo's size (~17k
  lines, 8 areas) the hunter and design need no extra conversations; a focused check covering every file needs 7.
- `exclude` (docs/setup.md) is the way to mark vendored or reference code; betterleaks still scans it. This repo has
  no `.bumblebee/config.yml`; listing `src/checks/design/jev.py` there would remove the vendored-jev noise.

## Gotchas
- Dev tools read `~/.pi/agent/auth.json` in place (`BB_CREDENTIALS`). Never copy credentials.
- `.tools/` holds the macOS scanner binaries for local runs (`BB_TOOLS_DIR=$PWD/.tools`).
- The osv offline DB is not in the repo. A fresh dry run needs `refresh-osv`, or a DB under `BB_DATA_DIR/osv-db`.
- `vendor/pi-claude-code/dist` is gitignored. Build it with `pnpm build:vendor`, or Opus falls back to the API route.
- Podman on macOS only mounts paths under your home folder; pass test files from `~/` (or via stdin), not `/tmp`.
- Orca workers running pi stop at "Dangerous Command Detected" on `rm -rf`. Tell them to keep scratch in /tmp
  without cleanup.
- Your ChatGPT Plus quota can't cover whole-repo reviews. Use the API key, or a Pro plan with the session-id fix.
