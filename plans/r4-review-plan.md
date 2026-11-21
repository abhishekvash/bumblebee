# Round 4: one review plan per PR

Spec: `plans/r4-review-plan-spec.md`. Phase 1 (this file) is the plan only: no code was changed. Line numbers are
for `006951f`.

## 0. The decisions on one screen

| Question | Decision | Why |
|---|---|---|
| Unit of the plan | A **unit** is one prompt-sized slice: an area, or one part of an area too big for one prompt (a huge file). Every reader reads whole units and never splits them again. | One partition for every stage, so coverage is one check. |
| Unit size | **100k characters of diff** (`BB_PLAN_CHARS`), measured on the diff the reviewer gets, not on logic lines. | The smallest reader is the LLM check: unit plus a hit list of up to 50k gives 150k, today's design budget. It is also about the area size round 3 actually reviewed this repo with (85–131k). |
| Area count | Grows with the PR. The cap of 8 (`BB_MAX_AREAS`) is removed. | A cap forces areas over the budget, and then every stage re-splits them (M3). |
| Ceiling | `BB_MAX_UNITS`, default **40** (about 4 MB of reviewable diff, about 85k lines). Above it, **no** AI stage runs, and the summary says why and how to fix it (`exclude`, split). Below it, everything is read. `0` turns the ceiling off. | A size limit is never partial or silent. At 40 units, stage 1 already takes about 3 h on 2 Opus slots. Above that, the PR is almost always vendored or generated content the planner didn't recognise. **The coordinator can veto this; it is the one decision that trades coverage for cost.** |
| Size nudge | Above **8 units**: "This PR needed N review areas (~L lines); consider splitting it. Bumblebee still reviewed all of it." It merges with the stacking nudge. | 8 was the old cap: past it, a PR is bigger than anything the old design planned for. This repo as one PR (9 units) gets it. |
| OCR | Keeps running **once over the whole PR**, with its own grouping. We map OCR's per-file `manifest.coverage` onto the plan's units for the coverage check. | `ocr review` has no include list (only `--exclude`). One run per area would break session resume and add a grouping call per area. OCR's groups (≤10 related files, token-capped) are already smaller than our areas. |
| Cross-area pass | One extra Opus conversation (hunter tools and evidence), given the plan and an **interface map**: the names each changed file imports from changed files in other areas, and where it uses them. The map is ≤60k characters; read code with tools. | This repo: 402 cross-area uses in 25k characters. |
| LLM checks | One job queue across all checks, 2 at a time. A rule-backed LLM check reads only the units holding its matches. The hit-list room is sized from the real list. | M3: today's checks run strictly one after another, and every rule check reserves 50k even for 3 matches. |
| Durable keys | Every per-unit key is the sha256 of the text that conversation reads (plus the check name or hit keys). Coverage maps results to units by their index in the stored plan. | M1 class: a key must name its input, not its position. |
| Legacy pipeline | Retire it: the `aiReview` path, the lead pass, `ocr.ts` (delegate mode), `eval/run.ts`, `eval/compare.ts`. `pipeline: legacy` and `lead: true` still parse, and add a config warning. | Nothing depends on it except two round-1 eval scripts. Their results stay in `eval/results/` and in git history. |

## 1. Current state

Six partitionings and budgets, and coverage logic in four places:

- **Areas.** `planAreas` (`src/review/areas.ts:123-227`) packs concerns (import graph plus same directory, union-find
  at `:140-161`) into areas of about `maxLines` logic lines (`BB_AREA_LINES`, 1500).
  - It has at most `maxAreas` areas (`BB_MAX_AREAS`, 8). At the cap, the per-area budget grows instead of the count
    (`:135-138`, `:202-205`).
  - It is computed in `prepare` (`src/review/pipeline.ts:141-162`). The import graph is built only when there are more
    logic lines than `BB_AREA_LINES` (`:147-150`).
  - It is stored as `Prepared.areas` (`:62`).
  - Splitting oversized concerns uses `files.find` in a loop (`areas.ts:183`), which is quadratic (run2 finding).
- **Hunter.** Each area is split again by `splitDiff(…, 180_000)` (`src/agents/hunt.ts:152,199-211`).
  - Parts run through `pool(parts, HUNT_PARALLEL=4)` (`:148-151,218`).
  - The key is `${key}-a${i}`, a position index (`:256`).
- **Design.**
  - It takes `p.areas` only when there are 2 or more areas (`src/checks/design/task.ts:340-344`), reads only source
    files (`:287`), and splits each area's diff again at 150k (`:275,347-368`).
  - It runs a queue of `BB_DESIGN_PARALLEL=3` (`:378-383`).
  - Its memo, request id and scratch dir are keyed by position: `design:conv:${i}`, `design:${headSha}:${i}`,
    `.design-${i}` (`:385-397`).
- **LLM focused checks.** Each check splits its own diff at 120k, or 70k when there are matches (`src/review/checks.ts:96-100,244-263`).
  - ast-grep matches go to the part whose ranges show them (`:248-258`), in batches of 200.
  - Jobs run **one at a time** across all checks (`:139`, `:268-316`).
  - Job keys are content-hashed (`jobKey`, `:86-94`; M1 fix). The check-level memo is keyed by name
    (`check-result:${check.name}`, `:231`).
  - A rule-backed LLM check runs a job for every part, even parts with no match (`:261`), although `docs/checks.md:20`
    says the LLM confirms each hit.
- **OCR.** It runs `ocr review` once over `deltaFrom..head` (`src/review/funnel.ts:42-79`,
  `src/review/ocr-review.ts:140-216`).
  - We read only `status`, `comments` and `summary.total_tokens` (`ocr-review.ts:192-215`), and ignore OCR's
    per-file `manifest.coverage`.
- **Legacy `aiReview`.**
  - It splits by OCR rule-group batches of 8 files (`src/review/ocr.ts:72-82`), then each batch again at 200k
    (`pipeline.ts:268`), and runs a whole-PR "main" pass split at 400k (`:312`).
  - The lead pass (`src/durable/tasks/review.ts:491-492,846-919`) runs only in this path.
  - Selected by `pipeline: legacy` (`src/config/repo-config.ts:28`, `review.ts:439,478-500`).
- **Verifier and lead.** They use `fitDiff(…, 120_000)` (`src/agents/verify.ts:245`, `review.ts:869`). Both are
  claim- or whole-PR stages; that is fine.
- **Coverage.** It is assembled in `renderSummary` (`src/review/render.ts:348-360,427`) from:
  - `ai.detail` (OCR and hunter failure strings, `funnel.ts:302-308`);
  - the verifier status;
  - `checks.failed`;
  - design `degraded` / `failed`.

  Elsewhere:
  - `ranOrigins` decides "possibly fixed" (`funnel.ts:320`, `aggregate.ts:186-191`).
  - `aiCovered` decides whether `lastReviewedSha` advances (`review.ts:740`).
  - `notInPrompt` (`render.ts:418`) is dead: no stage omits files any more.
- **Parallelism.**
  - Admission caps: `claude-code` 2, `openai-codex` 4 (`src/models/admission.ts:82`).
  - OCR runs its own process with `--concurrency 4` (2 on the API key) **outside** admission (`funnel.ts:58`).
  - There is no cap on parts (M3 in `eval/results/self-review/r3-product-review2.md`).

## 2. Measurements: this repo as one big PR

Measured the way round 3 did, with a throwaway script and no model calls:
- the snapshot repo is `main` = an empty commit and `pr` = this repo minus `eval/`, `spikes/`, `vendor/`, `plans/`,
  `rules/osv-probe/` and the lockfile;
- the script ran `fileWeights`, `buildImportGraph`, `planAreas` and `splitDiff`.

The snapshot: **92 files, 17,527 logic lines, an 800,459-character diff**. There are 54 files with import edges and
264 edges between changed files. Concerns: one `src` concern of 75 files and 15,987 lines, plus 4 small ones.

| Plan | Areas | Units | Area diff size (min / mean / max) | Notes |
|---|---|---|---|---|
| Today (1500 lines, cap 8) | 8 | 8 hunter, 8 design | 85k / 100k / 131k | The cap forced areas of about 2.2k lines. A `**/*` LLM check needs 8 parts at 120k and 14 at 70k. |
| Lines, no cap (1500) | 13 | 13 | 51k / 61k / 80k | — |
| **Chars, 100k (proposed)** | **9** | **9** | **31k / 89k / 99.8k** | 199 of 264 import edges cross areas. |
| Chars, 120k | 7 | 7 | 108k / 114k / 119k | — |
| Chars, 80k | 11 | 11 | 36k / 73k / 80k | — |

- **Interface map at 100k:** 402 cross-area symbol uses (an importer, the names it imports from a file in another
  area, and their use lines), 25,090 characters.
- **Cost and latency for this repo.**
  - Known numbers:
    - the hunter cost $0.36–0.61 per conversation on PR #38 (`eval/results/funnel4-pr38.json`);
    - the verifier costs about $0.35 per chunk of 8 claims (the same file);
    - run2 (8 areas, 311 claims) took 74 min and cost about $27;
    - OCR on the big4 PR took 1,568 s (`funnel-big4-sol62.json`).
  - Estimates, labelled as estimates: about $1–2 per hunter conversation on a 90k area.
    - Stage-1 Opus is 9 hunters plus 1 cross-area pass, about $10–20, against about $8–16 for today's 8.
    - Design is 9 Sol conversations (subscription).
    - A `**/*` LLM check is 9 jobs (8 today).
  - Latency: 10 Opus conversations on 2 slots is about 5 waves of 6–10 min, so 30–50 min. That is the critical path
    for stage 1, as today.
- **Scaling.** Each unit costs about 1 Opus-high conversation, 1 Sol design conversation (when it has source files)
  and 1 job per matching LLM check. Stage-1 Opus latency is about ⌈(units+1)/2⌉ × 6–10 min.

| Reviewable diff | ~Lines | Units | Stage-1 Opus | Notes |
|---|---|---|---|---|
| 100 KB | 2k | 1 | 1 | No cross pass, no nudge. |
| 800 KB (this repo) | 17k | 9 | 10, ~40 min | Nudge. |
| 2 MB | 45k | ~22 | 23, ~1.5 h | Nudge. |
| 4 MB | 85k | ~40 | 41, ~3 h | At `BB_MAX_UNITS`. |
| > 4 MB | — | > 40 | 0 | AI declined as a whole; scanners and deterministic checks still run. |

## 3. Design

### 3.1 The plan (`src/review/plan.ts`, new)

```ts
export const PLAN_VERSION = 1;
export type PlanUnit = {
  index: number;            // position in plan.units (stable within a task: the plan is checkpointed)
  id: string;               // sha256(PLAN_VERSION, unit diff text).slice(0, 16): content key
  area: number;             // index in plan.areas
  part: number; of: number; // 1 of 1 unless the area's diff is over budget (a huge file)
  name: string;             // area name, plus "(part k of n)" when of > 1
  paths: string[];          // files whose sections are in this unit
  ranges: Record<string, [number, number][]>;   // new-file line ranges per path (from splitDiff)
  chars: number;
  source: boolean;          // holds a design-reviewable source file
  aux?: true;               // skipped (generated/lock/build) files, read only by checks that match them
};
export type ReviewPlan = {
  version: 1; budget: number;
  areas: { name: string; paths: string[]; lines: number; chars: number }[];
  units: PlanUnit[];
  skipped: string[];        // generated/lock/build/excluded: not AI-reviewed (as today)
  totalLines: number; totalChars: number;
  stackNudge?: string; sizeNudge?: string;
  /** Set when units > BB_MAX_UNITS: no AI stage runs. */
  tooLarge?: string;
  /** Rendered cross-area interface map (≤ 60k), absent with one area. */
  interfaces?: { text: string; listed: number; total: number };
};
export async function buildPlan(i: { mirror; from; head; deltaPaths; exclude; checks; repo }): Promise<ReviewPlan>;
/** The unit's diff, recomputed exactly as the plan built it; `keep` filters sections (design: source; checks: matches). */
export async function unitDiff(p: Prepared, u: PlanUnit, keep?: (path: string) => boolean): Promise<string>;
export function readersOf(plan: ReviewPlan, checks: readonly CheckDef[]): Map<Stage, number[]>;
export function planCoverage(plan: ReviewPlan, reads: StageReads): CoverageGap[];
```

How `buildPlan` builds the plan:
1. Inputs:
   - `fileWeights` and `generatedByHeader` (reused, unchanged);
   - the delta diff, once (`prDiff(mirror, from, head, reviewable)`);
   - per-file section sizes from `sections()` (export it from `diff-budget.ts`).
2. Build the import graph only when the reviewable diff is over `budget`. This replaces the logic-line test at
   `pipeline.ts:147`.
3. `planAreas` changes:
   - it packs by **size in characters** (a `size` map replaces `weight` for packing; `lines` is kept for display and
     nudges);
   - there is no `maxAreas`;
   - a concern bigger than the budget is split by path (with a `Map` lookup, which fixes the quadratic `find`);
   - first-fit-decreasing as today.
4. For each area, take `prDiff(area.paths)` and `splitDiff(budget)`, which gives its units.
   - Units are the parts. A file over budget becomes a multi-part area, exactly as `splitDiff` already splits it.
   - The id is the hash of the part's text.
   - Units are ordered by area, then part.
5. Aux units: only when some LLM check's `paths` match a skipped (generated/lock) file. Those files get their own
   units, never mixed with code. Checks keep their current reach: a check on `**/package-lock.json` still works.
6. Nudges and the ceiling:
   - `stackNudge` as today (on concerns, by lines);
   - `sizeNudge` when code units > 8;
   - `tooLarge` when code units > `BB_MAX_UNITS` (default 40; 0 = off).
7. Interface map (§3.4).

The plan is stored in `Prepared` as `plan` (it replaces `areas`; `AreaPlan` stays internal to `areas.ts`).

- **Old checkpoints.** A task resumed from an old checkpoint has `areas` and no `plan`. It builds the plan at the
  start of the `ai` phase (deterministic) and goes on.
- **Unit text is not stored.** Units would be another copy of the delta diff in a WorkDoc JSON that is rewritten on
  every `saveWork`. `unitDiff` recomputes the text: same shas, same paths, same budget, so the same text.
- **Durable keys.** They are built from the hash of the **recomputed** text, never from the stored id. An upgrade
  that changes splitting therefore gets fresh conversations instead of another unit's memoized answer. Coverage maps
  by `index`.

### 3.2 Which stage reads which unit

| Stage | Reads | Prompt diff | Expected for coverage |
|---|---|---|---|
| Hunter (Opus high) | every code unit | the whole unit | every code unit |
| Cross-area (Opus high) | the plan and the interface map | none (it reads with tools) | ran once, when there are 2 or more areas |
| Design (Sol) | units with `source` | unit sections whose path is source (`isSource` moves into `plan.ts`) | every `source` unit |
| LLM check, no `rule` | units holding files that match `check.paths`, including aux units | unit sections of the matching files | those units |
| LLM check with `rule` | units holding at least one hit (a hit goes to the unit whose `ranges` hold its line, else the first unit with its file, as `checks.ts:248-258` does) | the unit sections of matching files, plus the hits in batches of 200 | every hit examined |
| OCR | the whole PR, once, its own grouping | — | every plan file OCR's own selection keeps (see §3.5) |
| Verifier, consolidator, gate, ledger, render | whole PR | unchanged (`fitDiff` 120k for claim context) | unchanged |

Every unit is at most 100k. The largest prompt any stage builds is a check's: 100k of diff plus a hit list of at
most 50k. Its room is now sized from the real list (`hitList.length`), not a fixed 50k (M3.1).

### 3.3 Coverage: one check

Each stage reports what it read in a single shape:

```ts
type StageReads = Record<Stage, Record<number /* unit index */, { done: true } | { failed: string }>>;
// Stage = "hunt" | "cross" | "design" | `check:${name}` ; OCR reports per path and is mapped to units
type CoverageGap = { stage: Stage | "ocr"; units: number[]; paths: string[]; reason: string };
```

- **`planCoverage`.** For each stage, the expected units (§3.2), minus the ones done, are its gaps. Gaps are grouped
  by reason. OCR is per path.
- **`renderSummary`.** It takes `gaps` and writes the "Not fully reviewed" line from them, for example:
  - `Opus hunter: 2 of 9 areas not read (`src (review)`: claude-code usage limit; …)`;
  - `OCR: 3 files not read (`big.json`: too large for OCR's prompt; `x.ts`: provider error)`;
  - `design: 1 of 6 areas`;
  - `check `no-raw-sql`: 1 of 4 areas`.

  It keeps the non-coverage entries: the AI review failed outright, verifier failed or partial, unanswered claims,
  focused checks that couldn't start (missing rule, ast-grep error), and the design index degraded. It drops the
  per-stage failure strings that duplicate the gaps, and drops `notInPrompt`.
- **Telemetry.** "How this review ran" lists the areas (as today), plus `N units` when that differs, plus the
  cross-area line: "cross-area pass: X of Y interfaces listed; F findings".
- **"Possibly fixed" becomes per path.** `aggregate` gets `reread(origin, path)` in place of `reranOrigins.has(origin)`.
  - `ai:hunt` holds for a path when every unit holding it was read by the hunter.
  - `ai:ocr` holds when OCR completed or reused the path.
  - `check:x` holds when every unit of x holding the path was read.

  This is strictly more precise than today. Today a partial hunter marks nothing, and a whole check failing marks
  nothing.
- **`aiCovered`, which advances `lastReviewedSha`.** It is true only when every code unit was read by the hunter, or
  every file in it was read by OCR.

  Today the rule is "ai not failed and hunt not failed", so a partial hunter whose missing areas OCR also missed still
  advances.

### 3.4 Cross-area pass

The input:
- the PR title, body and commits (as the hunter gets them);
- the area list (name, files);
- the interface map.

The interface map:
- **Edges.** Import edges between changed files in different areas (the atlas graph, already built for multi-area
  plans).
- **Names.** For each edge, the names imported and their use lines in the importer at head. Parse the import
  statement; for TS/JS that is the `{…}` list, for Python `from x import a, b`, for Go the package name.
- **Order.** Edges whose imported name appears on a changed line of the exporter's diff come first; they are the
  interfaces this PR changed. Then by number of uses.
- **Cap.** 60k characters. Edges past the cap are listed by file pair only ("also crossing: a.ts → b.ts, …"), so the
  model can grep them.

  Cutting this map is not a coverage gap: it is extra context. Every changed line is still read by the per-unit
  hunters. Telemetry says "X of Y interfaces listed".
- **Incremental reviews.** Only edges where one side is in the delta.

The instructions are the hunter's, narrowed: report only defects whose cause and effect are in different areas
(contract drift, state shared across areas, ordering between areas); read both sides before concluding. It uses
`HuntTools`, `submit_hunt`, quote checks and `severityOf` as they are. Its findings carry `meta.area = "cross-area"`
and `areaId = "x"`, so the per-area cap and labels work.

- **When it runs.** In stage 1, first in the Opus queue, with 2 or more code areas and at least one cross edge or
  changed export. It needs nothing from the hunters, and being blind keeps it independent. The consolidator merges
  duplicates.
- **Budget.**
  - Input ≤ 80k characters.
  - `maxTurns 40`, tier `hunt`.
  - Cost ≈ one hunter conversation.

### 3.5 OCR

What OCR does, from its source (`alibaba/open-code-review`, 1.13.13):
- **Grouping.** `internal/agent/grouping.go` asks the model to cluster the changed files into groups of at most 10
  (`maxFilesPerGroup`). A group over the per-group token limit degrades to one group per file
  (`enforceGroupTokenBudget`). Each group is one sub-agent.
- **Size gate.** `internal/agent/selection.go:44-57` excludes **any single file whose diff exceeds the prompt token
  limit** (`ExcludeTooLarge`).
- **Report.** Every file is reported in the JSON's `manifest.coverage`, with these lists:
  - `selected`;
  - `completed`;
  - `reused`;
  - `failed`, with a classification (`provider`, `timeout`, `budget`, …);
  - `excluded`, with `exclude_reason`: `unsupported_ext`, `too_large`, `binary`, `deleted`, `user_exclude`,
    `secret_exclude`, …

  The run state is `manifest.terminal_state` (`complete`, `partial`, `failed`, `skipped`), from `internal/session/manifest.go:165-252` and
  `cmd/opencodereview/output.go:352-470`.
- **No include list.** `ocr review` accepts no file list, only `--exclude` (`ocr review --help`).

**Decision.** OCR keeps one run over the PR. We don't push our areas into it with per-area `--exclude` lists:
- the exclude lists are gitignore patterns, so every path needs escaping;
- the argv grows with the file count;
- N sessions break `resumableSession`, which matches on from/to/model;
- every run pays its own grouping call;
- OCR's groups are already smaller than our units.

**The guarantee and the report.**
- `ocrReview` parses `manifest.coverage` into `files: Record<path, "done" | reason>`. A missing manifest (an older
  OCR) means "unknown", reported once as "OCR didn't report per-file coverage".
- `planCoverage` takes from the plan's code files:
  - **expected:** files OCR selected;
  - **gaps:** expected files OCR failed, files excluded as `too_large`, and selected files never completed.
- Files OCR excludes by type (`unsupported_ext` such as `.md`, `binary`, `deleted`) are OCR's scope, not gaps. The
  hunter reads them.
- The `too_large` files are named: "OCR: `x.json` too large for OCR's prompt (read by the Opus hunter)".
- OCR's `--timeout` scales with the plan: `max(25, 3 × units)` minutes, capped at 180.
  `BB_OCR_TIMEOUT_MIN` still overrides it.

### 3.6 Parallelism and limits

- **Admission is unchanged.** Admission slots are the real concurrency bound: `claude-code` 2, `openai-codex` 4.
- **Pools.** The pools decide queue order and memory, not provider load:
  - hunter, with the cross-area pass first: `BB_HUNT_PARALLEL` 4 (as today);
  - design: `BB_DESIGN_PARALLEL` 3 (as today);
  - LLM check jobs: new `BB_CHECK_PARALLEL` 2, one queue across checks.
- **Ceiling and nudge.**
  - `BB_PLAN_CHARS` 100k (unit size).
  - `BB_MAX_UNITS` 40, where 0 means off. Above it, `ocrStage`, `huntStage`, `runDesign` and the LLM parts of
    `runChecks` return `skipped`, with the reason `plan.tooLarge`. The summary leads with: "⚠️ Not AI-reviewed: this
    PR needs N review areas (~X lines), above this server's limit of 40. Split it, or add vendored or generated paths
    to `exclude`."
  - Scanners, deterministic checks, the gate and the ledger are unchanged.
  - `aiCovered` is false, so the next push reviews in full again.
  - Nudge at more than 8 units.
- **Retired.** `BB_AREA_LINES` and `BB_MAX_AREAS`. They are undocumented, so only the code changes. The new
  variables go into `docs/setup.md`.

### 3.7 Durable runtime

| Work | Key today | Key now |
|---|---|---|
| Hunter unit | `hunt-<from8>-<head8>-a<i>` (position) | `hunt-${sha(unit text)}` |
| Cross-area | — | `hunt-x-${sha(input)}` |
| Design unit | memo `design:conv:<i>`, request `design:<head>:<i>[:rN]`, scratch `.design-<i>` | memo `design:${sha(design text)}`, request `design:${sha}[:rN]`, scratch `.design-${sha16}` |
| Check job | `check-<name>-<jobKey>` (content) | unchanged (`jobKey` already hashes the diff and hit keys) |
| Check result memo | `check-result:<name>` | `check-result:<name>:${sha(sorted job keys)}` |
| OCR | `ocr:<from12>..<head12>` (range) | unchanged |
| Stage memos (`stage(runtime, "hunt" …)`) | per name, per task | unchanged (task-scoped; the plan is checkpointed) |

`runtime.memo` is task-scoped, so a new push (a new task) never reuses another range's unit even when the text is the
same.

Incremental reviews (`deltaFrom`):
- the plan is built from the delta diff and `deltaPaths`, as the areas are today;
- coverage and "possibly fixed" use the delta;
- the cross-area map is limited to delta edges.

### 3.8 Retiring the legacy pipeline

Nothing in `src/` needs it. Its parts:
- the `pipeline: legacy` branch (`review.ts:478-500`);
- `aiReview` (`pipeline.ts:217-409`);
- `runLead` (`review.ts:846-919`), `agents/lead.ts` and `LeadDoc` (`durable/docs.ts:207`);
- `review/ocr.ts` (delegate mode);
- `reviewerInstructions` (`prompts.ts:24`);
- the roles `batch` and `lead` (`models/index.ts:72,74`).

Only `eval/run.ts` and `eval/compare.ts` (round-1 model comparisons) use `ocrPlan`, `batchGroups`, `leadTurn` and
`reviewerInstructions`. They are deleted; their results stay in `eval/results/*.json` and `eval/RESULTS.md`.
`eval/funnel.ts` stays: it uses `hunt`, `verifyClaims` and `ocrReview`, so `hunt` keeps an "everything is one unit"
fallback for callers without a plan.

Config:
- `pipeline` stays in the schema as `z.enum(["funnel","legacy"])`, so an existing config doesn't turn into a config
  error. `legacy` adds a configErrors line ("`pipeline: legacy` was retired; the funnel ran").
- `lead: true` adds the same kind of line.
- `reviewerInput`, the `main` role (`model: deep` checks) and `TOLD_NOT_TO_REPEAT` (old ledger origins) stay.
- `LeadDoc` has no deployed data (no server is deployed yet: HANDOFF step 3), so its definition can go.

Docs and comments to update:
- `docs/setup.md:99`;
- `funnel.ts:8`;
- `models/index.ts:10`;
- the "both pipelines" comment (`subagent.ts:161`);
- HANDOFF.

## 4. Per stage: what changes

- **`prepare`** (`pipeline.ts:141-162`): calls `buildPlan` and stores `plan`. `Prepared.areas` is replaced; old
  checkpoints build the plan lazily.
- **`ai` phase** (`review.ts:415-477`):
  - when `plan.tooLarge` is set, it skips the per-unit stages;
  - the hunter receives `plan.units` and the cross-area input;
  - it passes `plan` to design and checks;
  - it computes `gaps = planCoverage(...)` and stores it in `Work`;
  - the legacy branch is deleted.
- **`hunt`** (`hunt.ts`):
  - takes `units: { index, name, areaName, area, of, paths, diff: () => Promise<string> }[]` and an optional
    `cross: { input }`;
  - drops its own `splitDiff` and keeps the L3 sibling-part wording (other parts are the same area);
  - the key is `hunt-${sha}`;
  - returns `reads` per unit index;
  - with no units, the fallback is one unit over `changedPaths` via `splitDiff` (for `eval/funnel.ts`).
- **Design** (`design/task.ts:283-522`):
  - iterates the `source` units, diff = `unitDiff(p, u, isSource)`, and drops its own `git diff`, `splitDiff` and
    `planned` logic;
  - keys as in §3.7;
  - returns `reads`;
  - triage and the index are unchanged;
  - `composeDesign` still caps the whole review at 7 findings.
- **Checks** (`checks.ts:102-334`):
  - deterministic checks are unchanged;
  - LLM checks build jobs over the units (§3.2), with hit-list room sized from the real list;
  - all LLM jobs from all checks go through `pool(jobs, BB_CHECK_PARALLEL)`; each check's results are assembled after
    the pool;
  - the memo key is content-based;
  - returns `reads` per check;
  - `failed` keeps only checks that couldn't start (rule missing, ast-grep error, baseline error). Unit failures
    become gaps.
- **OCR** (`ocr-review.ts`):
  - parse `manifest.coverage` (and `manifest.terminal_state`) into `files`, and keep `status` from the top-level
    `status` as today;
  - the timeout scales (§3.5).
- **Funnel** (`funnel.ts`): `huntStage` passes units and the cross input. `funnelOutcome` takes `ranOrigins` from the
  gaps, and `funnelSummary` drops `notInPrompt` and reports `huntAreas` and the cross-area count.
- **Aggregate** (`aggregate.ts:170-192`): `reread(origin, path)` replaces the origin-wide `reranOrigins` check for
  AI and LLM-check origins. Deterministic checks keep `checkCoverage`.
- **Render** (`render.ts:348-430`):
  - the coverage line is built from `gaps`;
  - `sizeNudge` and `tooLarge` lines are added;
  - units, the cross-area line and interfaces-listed go in telemetry;
  - the `notInPrompt` line is removed.
- **`review.ts` publish:** `aiCovered` comes from the gaps (§3.3).
- **Verifier, consolidator, gate, ledger:** unchanged.

## 5. What is reused

- **`splitDiff`** (`diff-budget.ts:193-214`, with M2 and L1 fixed) cuts the units, and its `ranges` home the hits.
- **`sections`** (`diff-budget.ts:44`) is exported for per-file sizes and for filtering a unit's sections (design,
  checks).
- **`fitDiff`** stays for the verifier only.
- **`fileWeights`, `generatedByHeader`, `isSkippable`, the union-find concerns, `nameUniquely` and the stack nudge**
  from `areas.ts`. Packing changes from lines to characters, and the cap goes.
- **`buildImportGraph` / `graphFor`** (atlas) feed both the concerns and the interface map.
- **`pool`** (`subagent.ts:335`) is used for the hunter, design (replacing its hand-rolled queue) and the check job
  queue. **`runSubagent`** and its failure rounds and memo are used as they are.
- **The hunter's `HuntTools`, `checkQuotes`, `related` and `severityOf`** are used for the cross-area pass.
- **`jobKey`** is used for check jobs, and the hit homing (`checks.ts:248-258`) moves into the plan as `homeUnit(plan, hit)`.

## 6. Decisions (open questions settled from the code)

1. **Size by characters, not logic lines.** Prompt budgets are in characters. A deletion costs 0.2 of a line in
   `weight` but its full length in the prompt. Lines stay for display and the stack nudge.
2. **Unit size 100k.** The reasoning:
   - The smallest reader is the LLM check: a 120k budget today, 70k with matches.
   - With the hit list sized on top (≤50k), every stage reads a whole unit in ≤150k, which is today's design budget.
   - On this repo it gives 9 areas of 31–100k, close to round 3's areas of 85–131k. That keeps hunter depth
     comparable and drops the cap-forced oversize.
3. **No area cap; the ceiling covers the whole review** (`BB_MAX_UNITS` 40). The user's rule forbids partial reads
   because of size. A whole-review refusal, named in the summary, is not a silent cut. M3's per-part ceiling would be
   a partial read, so it is not taken. **This is the decision most worth a second look.**
4. **Large data files are not skipped by size** (M3.3 not taken). That would be "not reading because of a size limit".
   Generated and lock files stay skipped by kind, as today, and `exclude` is the tool for fixtures.
5. **OCR keeps its own grouping**; its coverage is mapped (§3.5).
6. **Rule-backed LLM checks read only units with hits**, matching `docs/checks.md:13,20` ("the LLM confirms each
   hit"). Today's per-part job with no hits (`checks.ts:261`) reviews code the check's rule already ruled out.
7. **Aux units for skipped files**, built only when an LLM check matches them, so checks on lockfiles keep working.
   Hunter, design and OCR still skip those files.
8. **The cross-area pass is blind and runs in stage 1.** It needs no hunter output, it saves latency, and it keeps an
   independent view. It reads an interface map, not the diff; the per-unit hunters already read every line.
9. **Keys hash the recomputed text; coverage uses the unit index.** A key that names its input can't return another
   input's answer (the M1 class). The index is stable within a task because the plan is checkpointed.
10. **Unit text is not stored in the checkpoint.** WorkDoc is one JSON blob rewritten on every phase (`review.ts:125-133`),
    and it already holds `p.diff`. Recomputing the text is deterministic and cheap.
11. **"Possibly fixed" and `aiCovered` become per path and per unit.** It is the payoff of one plan, and it is
    stricter than today in both directions.
12. **Legacy is retired.** `pipeline` and `lead` still parse, with a warning, so no repo's config breaks.
13. **Parallelism stays bounded by admission.** Only checks gain a pool (2). Opus at 2 slots is the critical path. A
    configurable admission cap (`BB_CAPS`) is a later, operator-level change, not part of this round.

## 7. Risks

- **Hunter cost on mid-size PRs.**
  - Units of 100k replace the cap-forced 131k areas, so a PR between 800k and 1 MB gets 1–3 more Opus conversations
    than today. That is linear and visible in telemetry.
  - The risk is mitigated by the nudge, and by `BB_PLAN_CHARS` for operators.
- **Plan drift on upgrade mid-task.** If the splitting code changes between a crash and its restart, the recomputed
  unit can differ from the stored one.
  - Keys follow the new text, so there is no stale answer.
  - Coverage still maps by index, and an index whose paths changed is reported against the stored paths.
  - The verify step (V3) checks that a rebuild with the same code is byte-identical.
- **OCR manifest shape.** It is read from OCR source, not yet from a live run: no model calls were allowed.
  - The parser must tolerate a missing manifest: report "per-file coverage unknown" and keep the run-level status.
  - Capture one real JSON on the next permitted eval run.
- **The interface map is approximate.**
  - The import graph misses DI, events, URLs and dynamic dispatch (as `areas.ts:11` already says).
  - Python and Go name extraction is crude. The pass is told to grep.
- **More Sol conversations on one ChatGPT account.** Design 3 + checks 2 + OCR's own 4 run outside admission.
  Rate limits are handled by `RetryLater` and OCR's own retry/quota path; that is slower, not wrong.
- **A rule-backed check reads less.** If a team relied on a rule-backed LLM check also scanning code with no matches,
  it now reads less. The docs already describe the new behaviour, and it is noted in the HANDOFF.
- **A large deleted file is now packed by its real size** (it used to weigh 0.2 per line), which gives more units.
  That is correct: the hunter has to read it.
- **L2 is still open.** A single line longer than a unit makes an over-budget unit. Fix L2 (chunk an over-long line
  with a continuation marker) as part of this round, so "every unit fits every stage" holds without exceptions.

## 8. Verify without model calls (throwaway scripts in the scratchpad, no tests)

The snapshot repo is built as in §2 (`main` empty, `pr` = this repo minus eval/spikes/vendor/plans/osv-probe/the
lockfile). Scripts import from `src/` with `node script.ts`.

- **V1. Plan shape.** On the snapshot, at budgets of 100k, 50k and 20k, check that:
  - every reviewable delta path is in exactly one area;
  - every unit is within budget (after the L2 fix);
  - concatenating each file's unit texts gives back the file's body lines in order (round 3's checker);
  - the snapshot gives 9 units at 100k.
- **V2. Pathological diffs.** Reuse round 3's cases:
  - a 6,700-hunk file;
  - a 30k-line hunk;
  - a 300k-character line;
  - rename into a path with a space;
  - binary, mode change, `\ No newline`, C-quoted paths.

  Check the same properties as V1, plus aux units for a lockfile matched by a fake check.
- **V3. Keys.** Build the plan 3 times and compare: ids and every derived key (hunter, design, check job, check
  memo) must be byte-identical. Then:
  - edit one file in the snapshot and rebuild: only units holding that file change id;
  - shuffle the ast-grep hit order: job keys don't change.
- **V4. Coverage.** Hand-built `StageReads` and an OCR manifest fixture (written from the OCR structs in §3.5):
  1. all done;
  2. 1 hunter unit failed;
  3. OCR `too_large` and `failed(provider)`;
  4. 1 design unit failed;
  5. one check's unit failed;
  6. no OCR manifest.

  For each, print `planCoverage` gaps, the rendered "Not fully reviewed" and Coverage lines, `aiCovered`, and the
  "possibly fixed" set for a fake ledger.
- **V5. Interface map.**
  - On the snapshot: entry count, size (expect about 400 and about 25k) and determinism.
  - With a 20k cap: the "also crossing" tail lists every edge left out.
  - Incremental: on a 2-commit range, only delta edges.
- **V6. Size limits.** A synthetic PR (the snapshot copied ×5 under 5 directories, about 4 MB):
  - check the unit count, `sizeNudge`, and `tooLarge` at the default ceiling;
  - with `BB_MAX_UNITS=0`, no `tooLarge`;
  - render the summary with `tooLarge`.
- **V7. Check jobs.** Fake checks with:
  - no rule, matching `src/**`: one job per matching unit;
  - a rule with 450 hits in one unit: 3 jobs, all hits once, hit-list room sized from the list;
  - a rule with hits in 2 of 9 units: 2 jobs only.
- **V8. Old checkpoint.** A `Prepared` JSON without `plan` (taken from today's shape) goes through the `ai`-phase
  plan fallback (call the helper directly).
- **V9. Legacy retirement.**
  - `rg` for `aiReview|runLead|leadTurn|LeadDoc|ocrPlan|batchGroups|reviewerInstructions|"batch"|"lead"` shows no
    leftovers.
  - Parse a config with `pipeline: legacy` and `lead: true`: there is a configErrors line, and the funnel is selected.
- **Every commit:** `npx tsc --noEmit` and `npx biome check src` are clean.

## 9. Ordered checklist (phase 2, one commit per item)

1. **Small `diff-budget` changes.** Export `sections`, and fix L2 (split an over-long single line with a continuation
   marker; don't emit a header-only part). V2.
2. **`areas.ts`.**
   - Pack by a `size` map (characters).
   - Remove `maxAreas` and `BB_MAX_AREAS`.
   - Use a `Map` lookup in the oversized-concern split.
   - Keep the stack nudge on lines.
3. **`plan.ts`.** `buildPlan`, `unitDiff`, the `ReviewPlan`/`PlanUnit` types, `isSource`, `homeUnit`, aux units,
   `sizeNudge`, `tooLarge`, and the env vars `BB_PLAN_CHARS` and `BB_MAX_UNITS`. V1, V3, V6.
4. **Interface map.** It lives in `plan.ts` and uses the atlas graph. V5.
5. **`prepare` stores `plan`, and the `ai` phase falls back for old checkpoints.** `Prepared.areas` usage moves to
   `plan`. V8.
6. **Hunter on units, plus the cross-area pass.** Content keys, `reads`, the `eval/funnel.ts` fallback, and the
   `huntStage` wiring.
7. **Design on units.** Content keys and scratch, `pool` replaces its queue, `reads`.
8. **Checks on units.** Job builder, rule checks read only units with hits, hit-list room sized from the list, a
   shared `BB_CHECK_PARALLEL` pool, content memo, `reads`. V7.
9. **OCR.** Manifest coverage parse, and a timeout that scales with the units. Run V4 with the fixture.
10. **Coverage.**
    - `planCoverage` and `StageReads`, stored in `Work`.
    - The render coverage line comes from gaps; add the `sizeNudge` and `tooLarge` lines and the telemetry units and
      cross-area line; drop `notInPrompt`.
    - `aiCovered` from the gaps.
    - Per-path `reread` in `aggregate`.

    V4.
11. **The `tooLarge` path.** When it is set, the per-unit AI stages are skipped and the summary leads with it. V6.
12. **Retire legacy.**
    - Delete the `review.ts` branch, `aiReview`, `runLead`, `lead.ts`, `LeadDoc`, `ocr.ts`, `reviewerInstructions`,
      the `batch` and `lead` roles, `eval/run.ts` and `eval/compare.ts`.
    - Add the config warnings for `pipeline: legacy` and `lead: true`.

    V9.
13. **Docs.**
    - `docs/setup.md`: the env vars (`BB_PLAN_CHARS`, `BB_MAX_UNITS`, `BB_CHECK_PARALLEL`, `BB_HUNT_PARALLEL`,
      `BB_DESIGN_PARALLEL`, `BB_OCR_TIMEOUT_MIN`), drop `| legacy`, and say what a too-large PR gets.
    - `docs/checks.md`: rule checks read only units with matches.
    - HANDOFF: round 4 state, the numbers from §2, and the `BB_MAX_UNITS` decision.
14. **Final pass.** Run tsc and biome, and rerun V1–V9 on the final tree. Write a short results note into this file
    (measured units, map size, keys stable).
