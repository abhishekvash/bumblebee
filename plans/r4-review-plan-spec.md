# Task: plan "one review plan per PR" (Bumblebee, round 4)

Bumblebee is a self-hosted AI PR reviewer. Read `HANDOFF.md` first (Open items, item 0 describes this round).

## Problem
Each stage splits the PR its own way: OCR, hunter and design use `planAreas` (`src/review/areas.ts`, at most 8 areas,
areas grow with the PR); the round-3 `splitDiff` then splits oversized areas into parts per stage (hunter, design);
LLM focused checks split their own diff and ast-grep matches (`src/review/checks.ts`); the legacy pipeline
(`src/review/pipeline.ts` `aiReview`) has its own batches and parts. Several partitionings and budgets, coverage logic
duplicated per stage, and no cap on parts (open M3 in `eval/results/self-review/r3-product-review2.md`).

## Target
- Split the PR once, before any reviewer runs, into a **review plan**: areas sized to fit the smallest prompt budget of
  any stage that reads them, with the count growing with the PR (no fixed cap of 8 that forces oversized areas).
- Every stage that reads code (OCR, hunter, design, LLM focused checks) works through the same plan; coverage is one
  check: did every area get read by every stage that should read it? The "Not fully reviewed" line reports from that.
- Whole-PR stages stay whole: scanners, verifier (batched by claim), consolidator, gate, ledger, render.
- One cross-area pass so bugs that span areas are still caught (e.g. a hunter/Opus pass given the plan and the
  interfaces between areas: exports and call sites crossing areas). Decide what it reads and its budget.
- Cost and latency: decide part/area limits and parallelism (admission slots) so a huge PR is still fully read but
  doesn't explode; above a size, the summary says "this PR touches N areas; consider splitting it" and still reviews
  everything. Give numbers for this repo as a big PR (see how round 3 measured it).
- OCR: it runs its own tool (`ocr`); find out how it splits and whether it can take our areas (it supports file
  lists / excludes). If it can't, say what coverage guarantee we get and how we report it.
- Retire the legacy pipeline (`pipeline: legacy`) if nothing needs it; check config, docs and evals.
- Durable runtime: memo and requestId keys for per-area work must be content-keyed and stable across reruns (see
  round-3 M1); incremental reviews (`deltaFrom`) must still work.

## Rules
- **Phase 1 (now): plan only.** Write `plans/r4-review-plan.md`: current state (with file:line), the design, per
  stage what changes, what you reuse (`splitDiff`, `planAreas`, `fitDiff`, ...), risks, how to verify without model
  calls (throwaway scripts), and an ordered checklist. Decide open questions yourself from the code and note each
  decision with its reason. No code edits, no commits. Report with `worker_done`.
- Phase 2 (implement) comes later as a follow-up message: then tsc + biome clean before each commit, commit with
  `git -c user.email=bot@bumblebee.local -c user.name=bumblebee commit`, don't push or merge.
- No tests or test framework (user rule). Never run Bumblebee on itself or call models.
