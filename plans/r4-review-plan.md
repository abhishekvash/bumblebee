# Round 4: one review plan per PR

Spec: `plans/r4-review-plan-spec.md`. Two reviews of the first draft were written: Fable (2H 8M 6L) and Muse (5H 11M 8L).

**This plan needs no file under `eval/`.** Step 1 deletes the whole directory. The reviews were stored in
`eval/results/self-review/`, and they remain in git history (they are present at `7f57919`). Every finding is
summarized in Appendix A and answered in §10, and every number taken from `eval/` is copied into Appendix B.

This is revision 2. Every finding is answered in §10, and the coordinator's decisions on the reviews are applied. No
source code has changed yet: phase 2 starts only on an explicit go. Line numbers are for `799df7f`, where `src/` is
unchanged since `006951f`.

## 0. The decisions on one screen

| Question | Decision | Why |
|---|---|---|
| Unit | A **unit** is one prompt-sized slice: an area, or one part of an area too big for one prompt. Units are atoms: no stage splits one. | One partition, so coverage is one check. |
| Unit size | **100k characters** of the diff the reviewer gets (`BB_PLAN_CHARS`), stored in the plan. | Fits every reader with room for its extras (§3.2). Close to the areas round 3 reviewed this repo with. |
| Inventory | The plan's universe is **`deltaPaths`**. Every path is code (in exactly one unit), skipped by kind, or excluded. A path in none of them **fails the review** (prepare throws, and the check run says so). A failed inventory never claims coverage and never advances `lastReviewedSha`. | An empty or short plan must not read as "everything was reviewed" (Fable H2, Muse H3). |
| Renames | Every plan diff passes a rename's **old and new path**, so a moved file is a small rename section, not a whole new file. | A moved 30k-line package would otherwise be 14 units of unchanged code (Fable M2). |
| Readers | The hunter reads one unit per conversation. **Design and LLM checks pack several units' filtered sections into one conversation**, up to the budget, and a job marks all its units read. | Checks and design read thin slices; one job per unit would multiply cost (Fable M3, Muse H5). |
| Cross-area | **No extra pass.** Each unit's hunter gets its **slice of the interface map**: what its files export to other areas and import from them, with use sites. | Scales with the PR, costs no conversation, and turns "check the boundary" into a list of places to read (Fable M1, Muse M6). |
| Coverage | Expected sets come from **each stage's state** (ran, off, skipped by design, failed), not from the plan alone. AI off, triage skip, no source and no hits expect nothing. A refused (too-large, not forced) review shows only its own headline. | No false "Not fully reviewed" (Muse H1, Fable M7). |
| Unread paths | `lastReviewedSha` **always advances** after a published review. Paths no AI stage read are stored as `unreadPaths` and **carried into the next push's plan, diffed from the merge base**. | Strict coverage without a freeze: one bad unit doesn't force full re-reviews forever (Muse H2, Fable M8). |
| Retries | A failed unit, design job or check job is retried **once more inside the task** before it becomes a gap. | Fable M8. |
| OCR | One run over the PR, as today. **`ocr review --preview`** (no LLM) gives the expected set and every exclusion with its reason. The JSON's `manifest.coverage` gives completion. Exclusion reasons are an **allow-list**; anything else is a gap. | `ocr review` has no include list (Fable M5, Muse M3). |
| Size policy (user decision) | Up to **3 units** (~6k changed lines): normal review. **Over 3, up to 8**: full review, with a note at the top: "This PR is large (N units, about X min). Consider stacking." **Above 8**: no AI review. The summary says why, which directories make it big, and how to fix it. Scanners and the gate still run, and **the check never fails because of size**. Settings: `BB_MAX_UNITS` 8 (0 = off) and `BB_NUDGE_UNITS` 3, validated. | Full numbers in §2.2: 3 units ≈ 36 min / $10; 8 units ≈ 75 min / $27 (run 2's scale, which worked). |
| Override | A writer comments **`@bumblebee review --force`** (that head only), or adds the label **`bumblebee:force-review`** (persists while the label stays; only counted when a writer added it). The summary shows the estimated and actual cost (§3.8). | Genuinely big PRs (migrations, codemods) can still get a review, on purpose. |
| Whole-PR stages | The verifier is unchanged (claims in chunks of 8). The **consolidator gets a budget** of 600k characters per prompt (about run 2's single prompt, which worked). Above it, which in practice is only forced reviews, consolidate per group of areas, then one final pass over the inline candidates. | A forced 40-unit review's findings are about 2.9 MB (Fable H1, Muse H4). |
| Fairness | **A forced review uses at most one Opus slot** (a per-task limit of 1 on its Opus conversations), so the other slot stays free for other PRs and replies. No new scheduler. Reviews within the ceiling behave as today. | Simple, and the only reviews that hold Opus for hours are forced ones (Fable M6, Muse M11). |
| Keys | Per-unit durable keys hash the **full rendered input, instructions and tier**. Coverage maps by unit index in the checkpointed plan. | Muse M2. |
| Old checkpoints | **No compatibility.** `Prepared.plan` is required. An old in-flight task fails its phase through `guarded` (nothing is deployed). | Fable L1, Muse M7. |
| Legacy | **Retired first** (checklist step 1), with every leftover listed in §3.10. `pipeline: legacy` and `lead: true` still parse and add a config warning. | Muse M9, Fable L2, Muse L6. |

Decisions for the user are marked *User decision* in §6.

## 1. Current state

This section is unchanged from revision 1, which both reviews confirmed citation by citation, with one fix: the
hunter's key is at `hunt.ts:253`.

There are six partitionings and budgets, and coverage logic in four places:
- **Areas.** `planAreas` (`src/review/areas.ts:123-227`) packs import/directory concerns into areas of about 1500
  logic lines.
  - At most 8 areas (`:128,135-138,202-205`).
  - Built in `prepare` (`src/review/pipeline.ts:141-162`) from `fileWeights(...).catch(() => [])` (`:142`).
  - Only weights for delta paths reach the planner (`:158-159`).
  - The oversized-concern split uses `files.find` in a loop, which is quadratic (`areas.ts:183`).
- **Hunter.** Each area is split again at 180k (`src/agents/hunt.ts:152,199-211`), run with `pool(…, 4)` (`:218`),
  keyed `${key}-a${i}` (`:253`).
- **Design.**
  - Uses areas only when there are 2 or more (`src/checks/design/task.ts:340-344`), reads source files only (`:287`),
    and splits at 150k (`:275,347-368`).
  - Its own queue of 3 (`:378-383`).
  - Position keys (`:385-397`).
  - Its own `git diff` without `--no-ext-diff` (`:349-357`).
- **LLM focused checks.**
  - Each check splits its own filtered diff at 120k, or 70k when it has matches (`src/review/checks.ts:96-100,244-263`).
  - Jobs run one at a time across all checks (`:139,268-316`).
  - Content `jobKey` (`:86-94`), but a name-keyed result memo (`:231`).
  - A rule check runs a job for every part, even parts with no match (`:261`).
- **OCR.** One `ocr review` over `deltaFrom..head` (`src/review/funnel.ts:42-79`). We read `status`, `comments` and
  `summary.total_tokens` only (`src/review/ocr-review.ts:192-215`).
- **Legacy.**
  - `aiReview` (`pipeline.ts:217-409`), the lead pass (`src/durable/tasks/review.ts:491-492,846-919`), and
    `pipeline: legacy` (`src/config/repo-config.ts:28`, `review.ts:478-500`).
  - `atlasContext` is used only by `aiReview` (`pipeline.ts:255-260`).
  - The ledger read in the `ai` phase is only for legacy (`review.ts:420`).
- **Whole-PR Opus stages.**
  - Verifier: chunks of 8 claims, 2 at a time (`src/agents/verify.ts:173-174`).
  - Consolidator: every non-blocking finding in **one** prompt, up to about 1.2k characters per row, with `maxTurns 8`
    (`src/agents/consolidate.ts:109-111,205-222`). Its fallback is placement by severity (`:303`,
    `render.ts:361-362`).
  - Both share the `claude-code` admission cap of 2 with the hunter (`src/models/admission.ts:82`). Admission wakes
    waiters FIFO, with no notion of owner (`:182-216`).
- **Coverage today.**
  - The "Not fully reviewed" line is built in `src/review/render.ts:348-360,427` from `ai.detail`, verifier status,
    `checks.failed` and design status.
  - `ranOrigins` drives "possibly fixed" (`funnel.ts:320`, `src/review/aggregate.ts:186-191`).
  - `aiCovered` holds back `lastReviewedSha` (`review.ts:740,755-762`).
  - `notInPrompt` is dead (`hunt.ts:214`).

## 2. Measurements and the full cost model

### 2.1 This repo as one PR

These are the snapshot measurements of revision 1, which Muse reproduced exactly. The snapshot: `main` is an empty
commit and `pr` is the repo minus `eval/` (gone after step 1), `spikes/`, `vendor/`, `plans/`, `rules/osv-probe/` and
the lockfile.

| | Value |
|---|---|
| Files | 92 |
| Logic lines | 17,527 |
| Diff | 800,459 characters |
| Import edges between changed files | 264 |
| Today | 8 areas, forced by the cap, of 85k / 100k / 131k characters (min / mean / max) |
| Proposed (100k by characters) | 9 units of 31k / 89k / 99.8k |
| Edges crossing the 9 areas | 199 of 264 |

- **Where the 402 / 25k figure comes from (Muse M5).** The measuring script had a second part that rev 1 didn't
  describe. For every cross-area edge it:
  - regex-parsed the importer's TS `import {…} from "…"` statements whose specifier ends in the target's file stem;
  - listed each imported name with up to 6 use lines in the importer.

  That gave 402 (edge, name) entries in 25,090 characters, which is about 2.8k per unit, or about 5.6k when each
  entry is counted on both sides. It is TS-only and approximate, and it sizes the per-unit slices (§3.5), not a
  separate pass.

### 2.2 Full Opus cost per review (Fable H1, Muse H4)

The verifier, hunter and consolidator all run on the 2 `claude-code` slots. The model is calibrated on run 2 of the
self-review: 8 units, 311 claims (39 per unit), about 572 open findings (about 72 per unit), 74 min and about $27 list
price (Appendix B). Inputs per conversation:

| Stage | Conversations | Duration | List price |
|---|---|---|---|
| Hunter | u | 8 min each | $1.40 each |
| Verifier | ⌈39u / 8⌉ chunks | ~1.9 min of wall time per chunk at 2 in parallel | $0.35 per chunk (PR #38: $2.44 / 7) |
| Consolidator | 1 pass while its input ≤ 600k characters; otherwise G = ⌈72u × 1k / 600k⌉ group passes + 1 final pass | ~5 min per pass | ~$0.35 per 100k of input |

Stage-1 Sol work (OCR, design, checks) runs in parallel on the subscription and is not on the Opus critical path.
The verifier chunk duration (1.9 min) is fitted so that run 2's 8 units give 75 min ($27), against 74 min and ~$27
measured.

| Case | Units | Reviewable diff | ~Lines | Opus conversations (hunt + verify + consolidate) | Largest consolidator prompt | Time | List price |
|---|---|---|---|---|---|---|---|
| Small | 1 | 0.1 MB | 2k | 7 (1 + 5 + 1) | 72k | ~19 min | ~$3 |
| **Nudge threshold** | **3** | 0.3 MB | 6k | **19 (3 + 15 + 1)** | 214k | **~36 min** | **~$10** |
| **Ceiling (run 2 scale)** | **8** | 0.7 MB | 16k | **48 (8 + 39 + 1)** | 572k | **~75 min** | **~$27** |
| This repo as one PR | 9 | 0.8 MB | 17.5k | 56 (9 + 44 + 3) | 600k | — (above the ceiling: refused unless forced) | — |
| **Forced, 1 Opus slot (the policy)** | **40** | 3.6 MB | 80k | **241 (40 + 195 + 6)** | **600k** | **~12 h** | **~$135** |
| Forced, 2 slots (comparison only) | 40 | 3.6 MB | 80k | 241 | 600k | ~6.1 h | ~$135 |

What the numbers mean:
- **The nudge's X.** The minutes the nudge states are this column for the PR's own unit count. It is the full
  estimate: stage 1 plus verifier plus consolidator.
- **Sol.** In parallel with Opus: 1 OCR run (timeout `clamp(30 + 3u, 30, 180)` min, §3.6), at most u design
  conversations, and per LLM check at most ⌈filtered size / 100k⌉ jobs.
- **Review slot.** A forced 40-unit review holds one review slot (of `BB_MAX_REVIEWS` 4) for about 12 h, and a
  Claude Code subscription will hit its usage window several times on the way (each a durable sleep,
  `review.ts:273-281`). That is what the override buys, and the summary shows it before and after.
- **This repo.** As one PR it would be refused at the default ceiling (9 units > 8), like any PR over ~16k lines,
  unless forced.

Design and checks per unit: design is ≤ units (packed). A check costs ⌈its filtered sections / 100k⌉ jobs plus hit
batches. A `**/*` LLM check on this repo is 9 jobs (today 8). A check matching one small file in each of 9 units is
1 job (rev 1 said 9).

## 3. Design

### 3.1 Inventory and the plan (`src/review/plan.ts`, new)

```ts
export const PLAN_VERSION = 1;
export type PlanArea = {
  name: string;
  paths: string[];                      // new paths
  renamedFrom: Record<string, string>;  // new → old, for every rename in the area
  from: string;                         // diff base: deltaFrom, or the merge base for carried (unread) paths
  lines: number; chars: number;
  aux?: true;                           // skipped-by-kind files, read only by checks aimed at them (§3.2)
};
export type PlanUnit = { area: number; part: number; of: number; paths: string[]; chars: number; source: boolean };
export type ReviewPlan = {
  version: 1; budget: number;           // the budget lives here; unitDiff never reads the environment (Fable L5)
  areas: PlanArea[]; units: PlanUnit[];
  skipped: string[];                    // generated/lock/build: not AI-reviewed, by kind
  excluded: string[];                   // repo `exclude`: never read or reported on
  carried: string[];                    // unread paths from the last review, diffed from the merge base
  totalLines: number; totalChars: number;
  estimate: { opus: number; minutes: number; usd: number };  // §2.2 model, for this plan's unit count
  stackNudge?: string;
  size: "normal" | "large" | "tooLarge";       // ≤ nudge, ≤ ceiling, > ceiling (§3.8)
  /** Above the ceiling: what makes it big, by unit size per directory (top 5), and the deletion share. */
  top?: { dir: string; units: number; chars: number; share: number }[]; deletedShare?: number;
};
export async function buildPlan(i: {
  mirror; mergeBase; from; head; deltaPaths; carried; exclude; checks; budget; maxUnits;
}): Promise<ReviewPlan>;
export async function unitDiff(p: Prepared, u: PlanUnit, keep?: (path: string) => boolean): Promise<string>;
export function expectedUnits(plan: ReviewPlan, stage: Stage, state: StageState, ctx): number[];  // dispatch AND coverage
```

`buildPlan`, step by step:
1. **Universe.** It is `deltaPaths` (the `--name-status -z` inventory), plus `carried ∩ changedPaths`. Each path is
   classified:
   - **excluded**: repo `exclude`;
   - **skipped**: generated, lock or build, by `isSkippable` without exclude, or by `generatedByHeader`;
   - **code**: everything else.
2. **Weights and sizes.**
   - `fileWeights` gives lines and **rename pairs**: it already parses the old path (`areas.ts:57,66-69`). A
     `renamedFrom` map is kept.
   - Sizes come from one delta diff with `-M` over the code paths **and their old paths**, cut by `sections()`.
     `sections()` is exported from `diff-budget.ts` and keys a rename section by the new path.
   - A code path with no weight or no section gets a default size, so it is still planned.
   - A failure of `fileWeights` or `prDiff` **throws**. `prepare` fails closed through `guarded`, which writes a
     check-run failure naming the phase. Nothing is caught into an empty list (the old `pipeline.ts:142` catch is
     removed).
   - Carried paths are measured on a second diff from the merge base.
3. **Graph.** The import graph (`graphFor`) is built when the whole PR (`p.diff`) is over the budget. It feeds the
   concerns and the interface slices (§3.5). A failure leaves the graph empty, and that is recorded
   (`plan.graph = "unavailable"`) and shown in telemetry.
4. **Areas.** `planAreas` packs by **characters** (a `size` map; `lines` is kept for display and the stack nudge).
   - There is no `maxAreas`.
   - Oversized concerns are split in path order, with a `Map` lookup.
   - Carried paths form their own areas (`from = mergeBase`). They are never mixed with delta paths, so an area has
     one diff base.
5. **Units.**
   - For each area: `prDiff(area.from, head, paths + old paths of its renames)`, then `splitDiff(budget)`.
   - `unit.paths` are the section paths. A section whose parsed path is not an area path is a build error.
   - Only the part's size is stored, not its text or ranges (Muse simplification). `unitDiff` recomputes the text
     and the ranges from `plan.budget`.
6. **The run-time invariant** (it stays in the code).
   - code ∪ skipped ∪ excluded = universe, and the three are disjoint.
   - Every code path is in at least one unit's `paths`. A path is in more than one unit only when its area is
     multi-part.
   - On a mismatch, `buildPlan` throws with the paths that are out. The review fails loudly (the check run shows
     "Bumblebee hit an internal error", and the server log names the paths). It never reports coverage and
     `lastReviewedSha` doesn't move, because `finish` is never reached.
7. **Aux units** (Fable M4, Muse M4).
   - They are built only for an LLM check whose matching files in this PR are **all** skipped-by-kind: a check aimed
     at lockfiles or generated files. Repo-`exclude`d files are never eligible.
   - A broad check (`**/*`) doesn't read skipped files, like the hunter, design and OCR. Its telemetry line says
     "skipped on purpose: N generated/lock files".
   - Aux units count toward the ceiling.
8. **Size class.**
   - `stackNudge` as today.
   - `size` is `normal` (units ≤ `BB_NUDGE_UNITS`), `large` (≤ `BB_MAX_UNITS`) or `tooLarge`, and `estimate` is the
     §2.2 model for the unit count.
   - When `tooLarge`, `top` lists the top 5 directories by the unit characters they contribute (a directory is
     collapsed to the deepest level that still holds more than 10% of the size), with their share, plus the share
     that is deletions (Fable L4).
   - Forcing (§3.8) is decided in the `ai` phase, not in the plan, so the plan stays a pure function of the diff.

The plan is stored in `Prepared.plan`, required. `Prepared.areas` and the whole-PR `fitDiff` of the lead go.

Environment variables (Muse L4) are parsed by one guarded helper, `envInt(name, default, min)`, the `HUNT_PARALLEL`
pattern: NaN, 0 or a negative value falls back to the default. 0 means off only where documented (`BB_MAX_UNITS`).
- `BB_PLAN_CHARS` 100000 (min 20000);
- `BB_MAX_UNITS` 8 (0 = off);
- `BB_NUDGE_UNITS` 3 (0 = no nudge; it is clamped to ≤ `BB_MAX_UNITS` when that is on);
- `BB_CHECK_PARALLEL` 2.

### 3.2 Readers and packing

| Stage | Conversation input | Packing |
|---|---|---|
| Hunter (Opus high) | one code unit, plus its interface slice (§3.5) | 1 unit per conversation |
| Design (Sol) | the source sections of consecutive `source` units | packed up to `budget`; a unit's subset is never split |
| LLM check, no rule | the sections of the check's matching files from consecutive units (or aux units) | packed up to `budget` |
| LLM check with rule | the matching sections of the units that hold its hits, plus a hit list | units packed up to `budget`; hits batched by **rendered characters ≤ 40k** (one line ≤ 300 chars with its path), so a unit with many hits is several jobs over the same diff |
| OCR | the whole PR, once | its own grouping |

Whole-PR stages (verifier, consolidator, gate, ledger, render) are covered in §3.7.

- **Coverage atoms.** A finished job marks every unit it packed as read for that stage, and a failed job marks all
  of them as gaps.
- **Hit homing.** A hit goes to the unit whose recomputed ranges hold its line, else the first unit with its file.
  This is the logic of `checks.ts:248-258`, moved into `plan.ts`.
- **Prompt sizes** (Muse M10):
  - hunter ≤ 100k unit + 8k body + 4k commits + file and area lists (other areas capped at 12 files each) + an 8k
    slice ≈ 135k characters;
  - check ≤ 100k + 40k hits + instructions ≈ 145k;
  - design ≤ 100k + persona.

  The check is about 20% above today's ~122k. The check tier (Sol) has a context far above 40k tokens; the budget is
  about attention, and 145k is within design's current 150k. The hit-list cap is now real (batched by rendered
  characters), where today's fixed 200 hits could exceed 50k with long paths.
- **Over-budget units** (Muse M8). A unit can exceed the budget only when it holds a single line longer than the
  budget. `splitDiff` keeps that line whole and correct, and it already never emits a header-only part. Line
  chunking is **not** done: it would break `@@` counts and anchors.

### 3.3 Stage state and coverage (Muse H1, H2, M1; Fable M7)

Every stage reports a state, and coverage expects units only from a stage that should run:

```ts
type StageState =
  | { kind: "ran" }                          // expected: expectedUnits(...)
  | { kind: "off"; why: string }             // AI off (config, bot author, --no-ai), design disabled: expects nothing
  | { kind: "skipped"; why: string }         // by design: triage skip, no source files, no hits, tooLarge: expects nothing
  | { kind: "failed"; why: string };         // couldn't start (admission unavailable, preview failed …): every expected unit is a gap
type StageReads = Record<number /* unit */, { done: true } | { failed: string }>;
type CoverageGap = { stage: string; units: number[]; paths: string[]; reason: string };
```

`expectedUnits(plan, stage, state, ctx)` is the **one** function both the stage's dispatch and `planCoverage` call
(Muse L8):
- hunter → code units;
- design → `source` units;
- check x → units with matching files, or units with hits for a rule check, plus aux units for an aux check;
- OCR → per path (§3.6).

Rules:
- **Nothing to read.** A stage with no expected units (zero code units, no hits, no source) is `skipped`, with no gap.
- **`tooLarge` and not forced.** All per-unit stages are `skipped: tooLarge`, and the summary shows only the
  too-large headline (§3.8), never a "Not fully reviewed" line.
  - The verifier and consolidator still run on the non-AI claims (linters, deterministic non-blocking checks), which
    are small.
  - `ai.status` is `skipped`, with the reason (Fable M7).
- **Gaps** are expected minus done, grouped by stage and reason. OCR gaps are per path, mapped onto units.
- **The "Not fully reviewed" line** is built from gaps, capped (Muse L7): at most 5 stage entries, each with at most
  3 names and "+N more". The full list goes in the check run. It keeps the non-unit entries: verifier failed or
  partial, unanswered claims, a check that couldn't start (missing rule, ast-grep error). The design index being
  degraded is a note, not coverage.

**`reread(origin, path)`, which decides "possibly fixed"** (Muse M1). Each origin needs:
- `ai:hunt`: the hunter ran and every unit holding the path is done. A path in no unit gives false.
- `ai:ocr`: OCR ran, and the path is `completed` or `reused` in its manifest.
- `check:x` without a rule: x ran, and every unit holding the path among x's expected units is done.
- `check:x` with a rule and LLM: ast-grep completed over the file. That is the re-read for a clean file, so hitless
  files count, as today's `ranOrigins` does (`checks.ts:220-224`). If the file had hits, their units must also be
  done.
- `TOLD_NOT_TO_REPEAT` origins: never.
- Empty scope: false.

The deterministic **fixed** branch keeps `reranOrigins` plus `checkCoverage` (`aggregate.ts:180-182`). `aggregate`
gets `reread` in place of the origin-wide test in the AI and LLM-check branch.

**Unread paths and `lastReviewedSha`** (Muse H2, Fable M8; this replaces `aiCovered`):
- `unread` = the code paths that neither the hunter nor OCR read, judged **per file**:
  - when AI is off: `[]`;
  - with zero code paths: `[]`;
  - with `tooLarge` and not forced: every code path. The next push carries everything again, so the PR stays refused
    until it shrinks or is forced; that is consistent with "never partly reviewed".
- `finish` advances `lastReviewedSha` after any published review, as today, and sets `PrState.unreadPaths = unread`.
  The compare-and-set on generation and epoch is unchanged.
- The next incremental `prepare` adds `unreadPaths ∩ changedPaths` to the universe as **carried** areas diffed from
  the merge base.
  - A file nobody read is reviewed whole next time, alone, instead of the whole PR again.
  - A full review (`full`, the over-50% fallback, a force-push or a merged base) ignores carried paths: it reads
    everything anyway.
- **The repeated-failure case.** A unit that fails on every push carries its own paths each time, at about one unit's
  cost per push, never the whole PR. It stays named in "Not fully reviewed" each time.

### 3.4 Retries, durable keys and memo precedence (Fable M8, Muse M2, L2)

- **Retry once in the task.** Each pool (hunter units, design jobs, check jobs) runs; then the items that failed run
  **once more** (`runSubagent` starts a fresh round by itself, `subagent.ts:84-90`). Only after that is a failure a
  gap. `RetryLater` still ends the phase in a durable sleep, as today.
- **Keys** are the sha256 of `tier + instructions + rendered input`, cut to 16 characters:
  - hunter: `hunt-<h>`;
  - check job: `check-<name>-<h>`, which replaces `jobKey`;
  - check result: no check-level memo any more. `runSubagent`'s `sub:<key>:result` already memoizes each job, and
    the name-keyed `check-result:` memo (`checks.ts:231`) goes.
  - design has four keys: conversation `design:<h>:conv[:rN]`, result `design:<h>:result`, failed rounds
    `design:<h>:failed:<n>`, request `design:<h>[:rN]`. Its scratch is `.design-<h>`.
  - OCR: `ocr:<from12>..<head12>`, with the preview at `ocr-preview:<same>`.
- **Precedence.** `stage(runtime, name)` (`review.ts:140-151`) memoizes a whole stage outcome, `reads` included,
  unless its status is `failed`. So a phase rerun returns the stored outcome first, and per-unit keys act only inside
  a stage run. This is intended: failed units were already retried in the task and are carried to the next push.
  `runChecks` gets a `status` (`partial` when a job failed), so this is explicit.
- **What stays the same across a model re-pick.** A design conversation keeps the model it was created with across
  a retry that re-picks, as today.
- **Old outcomes.** No old checkpoints are supported (§0). A stage outcome without `reads` is a bug, never "done".

### 3.5 Cross-area: per-unit interface slices (Fable M1, Muse M5, M6, L3, L5)

There is no separate pass, no new origin and no new key. Each hunter prompt gets, inside an `untrusted("interfaces")`
block, its unit's slice:
- **Used elsewhere.** For each name this unit's files export that changed files in other areas, or PR files outside
  the delta, import: the importer's `file:line` use sites (at most 6 per name).
- **Used here.** For each name this unit imports from such files: the exporter, marked `*changed*` when the name
  appears on a changed line of the exporter's diff.

Bounds and sources:
- **Cap.** 8k characters per slice. Past it: "also crossing: a.ts → b.ts, …" by file pair, so the model can grep.
- **Edges.** From the atlas graph (file → file). Names come from parsing the importer's import clause for the target:
  - TS/JS: named, default and namespace imports, including `export … from` re-exports;
  - Python: `from m import a, b`, and `import m` as the module name;
  - Go: the package name.

  The graph's limits stand: TS/JS/Py/Go only, at most 20k files, and files over 500k skipped
  (`structure.ts:150-154,174`). The slice says it is approximate. When the graph is unavailable, telemetry says so.
- **Incremental reviews** (one rule, as Fable asked). The slices use edges between delta files and **all PR files**
  in other areas or outside the delta. The graph is built over the PR's changed paths, not only the delta, so the
  boundary to earlier pushes is visible.
- **Where findings land.** The hunter still keeps only findings on its unit's delta paths (`hunt.ts:282`). A
  cross-boundary defect is anchored on the delta side; a defect that can only be anchored on an unchanged caller is
  dropped, as today. This is a known limitation.
- **Construction is the largest new-code item** (Muse M5): import-clause parsing per language, plus a use scan of
  the importers at head. It is computed in the `ai` phase from the cached graph and is not stored.

### 3.6 OCR (Fable M5, L6; Muse M3, L3)

1. **Preview.** `ocrStage` first runs `ocr review --preview --format json` with the review's own range, rule file and
   exclude. It needs no LLM.
   - It has its own 180 s timeout, because Fable saw a preview hang on a 3 MB single-line JSON. It is memoized under
     `ocr-preview:…`.
   - It gives `will_review` and `exclude_reason` per file.
   - If the preview fails, the stage still runs the review, and coverage falls back to the manifest's `excluded` list
     (1.13.13 has one: `manifest.go:243,253`). If that is missing too, OCR coverage is "unknown": every expected file
     is a gap, "OCR coverage unknown".
2. **Exclusion reasons**, the allow-list for the 1.13.13 set (`internal/model/preview.go:11-25`):

   | Reason | Treatment |
   |---|---|
   | `unsupported_ext`, `binary`, `deleted`, `user_exclude` (the repo's `exclude` or its base `rule.json`) | Scope: no gap. |
   | `too_large`, `default_path`, `secret_exclude`, `provider_directory` | A gap, **unless the Opus hunter read the file**. Then it is a telemetry note: "OCR skipped `x` (too large); the hunter read it". |
   | Any other or unknown reason | A gap (fail closed). |

3. **Completion** comes from the review JSON's `manifest.coverage`: `completed` or `reused` means done; `failed`
   (with its classification), `waived` (an explicit user waiver, which we never issue) or absent means not done.
   - It is a **file-level** claim by OCR. The summary's Coverage line rests on OCR's own bookkeeping plus the
     hunter's; the docs say so plainly.
   - With no manifest, the old status rule applies: `complete` means every expected file is done, anything else
     means none.
4. **Expected set**: plan code paths with `will_review = true`.
5. **Fixtures.** The V4 fixtures are built from the real `run_manifest` records in `~/.opencodereview/sessions`
   (1.13.6, keys only, as Fable read them). The parser is checked on where the CLI JSON puts `manifest` in 1.13.13
   (`output.go:352-371`). There are no evals any more. The real shape is checked without a model in **V12**, then
   confirmed by the pilot: for the first pilot reviews the server logs the OCR envelope's keys and coverage counts
   (no comment text).
6. **Timeout.** `--timeout` is OCR's budget for its concurrent tasks (`ocr review --help`). Bumblebee also derives its
   kill deadline from it (`ocr-review.ts:177`). The formula is `clamp(30 + 3 × units, 30, 180)` minutes, overridden by
   `BB_OCR_TIMEOUT_MIN`.
   - The floor of 30 is above big4's measured 26 min (1,568 s). Big4's unit count isn't recorded; V4 adds a
     "timeout" manifest case.
   - At the default ceiling (8 units) the formula gives 54 min; for a forced 40-unit review, 150 min.

### 3.7 Whole-PR stages at scale (Fable H1, Muse H4)

- **Verifier.** Unchanged: chunks of 8, 2 at a time, claim context through `fitDiff` 120k. Its cost is now in §2.2.
  In a forced review it runs one chunk at a time (§3.8).
- **Consolidator budget.** `CONSOLIDATE_CHARS` = 600k of rendered findings per prompt.
  - Run 2's single prompt was about 576k characters (estimated at about 1k per row) and worked. So at or under the
    default ceiling (8 units ≈ 572k), the consolidator is **one pass, as today**. V11 measures the real rendered size,
    and if run-2-sized inputs measure above 600k, the budget is lowered to the measured size.
  - Above the budget (in practice only forced reviews):
    1. Group findings by plan area. A path in no area joins the area holding its directory, else an "other" group.
       Areas are packed into groups of at most 600k.
    2. Consolidate each group (merge, place, rank inside the group), keyed by its fingerprint digest.
    3. Run **one final pass** over every group's inline keepers. It merges duplicates across groups and ranks globally.
    4. Summary-only rows are not merged across groups. This is a known loss; those lists are capped anyway.
  - A forced 40-unit review has about 2.9 MB of findings: 5 group passes of ≤600k plus a final pass, estimated at
    ~200 candidates × 1.2k ≈ 240k.
  - If the final input still exceeds 600k, it is split by group order, and the summary says "consolidated by area (no
    global ranking)".
  - V11 prints the largest prompt for synthetic 8-unit and 40-unit finding sets.
- **Gate, ledger, render.** Whole-PR, unchanged except for coverage (§3.3).

### 3.8 Size policy, override, fairness (user decision; Fable M6, L4; Muse M11, L8)

**Classes**, from `plan.units.length`, with aux units counted:

| Units | Class | What happens |
|---|---|---|
| ≤ `BB_NUDGE_UNITS` (3) | normal | Review as usual. |
| ≤ `BB_MAX_UNITS` (8) | large | Full review. The top of the summary says: "This PR is large (N units, about X min). Consider stacking." X is the §2.2 estimate for N (stage 1 + verifier + consolidator). |
| > `BB_MAX_UNITS` | tooLarge | **No AI review unless forced** (see the list below). |

When a `tooLarge` review isn't forced:
- OCR, the hunter, design and the LLM checks are `skipped: tooLarge`.
- The verifier and consolidator run only on non-AI claims (linters, non-blocking deterministic checks).
- Scanners, deterministic checks, the gate and the ledger run as usual. **The check run's conclusion comes from the
  gate only, so size never fails it.**
- The summary leads with: "Not AI-reviewed: this PR is too large for an automatic review (N units, ~L lines; a full
  review would take about X h and ~$Y). Most of it is in: `fixtures/` 4 units (48%), `src/legacy/` 2 units (21%),
  …; 30% of the size is deletions. To fix: stack the PR into smaller ones, or add generated or vendored paths to
  `exclude` on the default branch (config is never read from the PR). A maintainer can force a full review with
  `@bumblebee review --force` or the `bumblebee:force-review` label."
- Every code path is carried as unread (§3.3).

**The override.** A forced review is a `tooLarge` review that runs in full. Two ways to force it:

1. **`@bumblebee review --force`** (comment).
   - `parseCommand` reads the `--force` argument into `{ kind: "review", full: true, force: true }`.
   - The webhook's existing writer check for review commands applies (`webhooks.ts:58-76`: admin, maintain or write).
   - The router carries `force` on the queued review (`PendingReview.force`, `ReviewInput.force`).
   - **It applies to that head only.** The commenter approved the cost of the change they saw. A later push can make
     it much bigger, and a flag hidden in an old comment would silently keep authorising more. The next push is
     usually an incremental review of a small delta, which needs no force. If the delta is itself too large, it asks
     again.
2. **The label `bumblebee:force-review`.**
   - On `pull_request.labeled` with that name, the webhook looks up the `sender`'s permission, as for review
     commands. Only a writer counts.
   - A writer's label records `PrState.forceLabel = { by, at }` and queues a full review of the current head.
   - `unlabeled` clears it. A non-writer's label is ignored and logged. GitHub lets triage users label, so the
     permission check matters.
   - **It persists across pushes while the label stays.** It is visible on the PR, any writer can remove it, and it
     suits a long migration PR that is pushed many times.
   - A label added while Bumblebee missed the webhook isn't counted until it is re-added; this is documented.

`forced = input.force || PrState.forceLabel !== null`, decided in the `ai` phase.

The summary of a forced review starts with: "Forced full review (by @x, label|command): N units. Estimated ~X h /
~$Y; actual Z h / ~$W." The actual figures are the task's wall time (`Work.startedAt` to publish) and the list-price
cost already summed in the cost line.

**Fairness: a forced review takes at most one Opus slot.**
- A per-task limit of 1 applies to Opus conversations (tiers `hunt`, `verify`, `consolidate`, and `main` for deep
  checks).
- `runSubagent` and the consolidator call get an optional `limit` (a semaphore registered for the task in the `ai`
  phase when it is forced). They take it before `admission.with`.
- The other `claude-code` slot stays free for other PRs and replies.
- Reviews within the ceiling (≤ 8 units, about 75 min at most) use both slots, as today.
- The cost: a forced 40-unit review takes ~12 h instead of ~6 h (§2.2), and holds one review slot (of
  `BB_MAX_REVIEWS` 4) all that time. `docs/setup.md` says so.
- On the Sol side, design and checks of a forced review use a pool of 1 each, so they don't fill the 4
  `openai-codex` slots. OCR's own process stays outside admission, as today, at its configured concurrency.

**Pools within the ceiling:**
- hunter `BB_HUNT_PARALLEL` 4 (admission caps it at 2);
- design `BB_DESIGN_PARALLEL` 3, now a `pool` in place of its own queue;
- LLM check jobs: a new shared pool `BB_CHECK_PARALLEL` 2 across checks.

### 3.9 Hunter and design input details

- **`areaId` stays the area index**, so the per-area hunter cap (`funnel.ts:168,242-249`) doesn't multiply by parts.
  The `huntAreas` telemetry counts areas, and units are shown separately (Muse L8).
- **The other-areas list** in a hunter prompt keeps the 12-files-per-area bound (`hunt.ts:227`). At 20 areas it is
  ≤ ~8k.
- **Design reads through `unitDiff`.** This drops design's own `git diff`, so it gains `--no-ext-diff`,
  `--no-textconv` and fixed prefixes.

### 3.10 Retiring legacy (step 1 of the checklist; Fable L2, Muse L6, M9)

Delete:
- the `review.ts` legacy branch (`:478-500`), `runLead` (`:846-919`), and the ledger read used only by legacy
  (`:420`);
- `aiReview` and `ledgerSliceFor` (`pipeline.ts:217-409`), and `AiOutcome.prompts` with its sink (`pipeline.ts:214`,
  `review.ts:494`);
- `src/review/ocr.ts`, `src/agents/lead.ts`, `LeadDoc` (`docs.ts:207`), and `PrState.leadConversationId` (`docs.ts:63,92`,
  `router.ts:103`);
- `reviewerInstructions` (`prompts.ts:24`), and the `batch` and `lead` roles (`models/index.ts:24,72,74`);
- `atlasContext` (`atlas/context.ts:54`) and whatever only it uses (history and blast-radius helpers, if `rg` shows
  no other user). `graphFor`, `buildImportGraph` and `whoUses` stay;
- **The whole `eval/` directory** (user decisions: "we don't need evals anymore"; the results go too):
  - the harness: `eval/run.ts`, `compare.ts`, `funnel.ts`, `mine.ts` and `build-known.ts`;
  - `eval/cases/`, `eval/results/` (including the self-review reports, the product audit and both plan reviews),
    and `eval/RESULTS.md`;
  - `"eval"` in `tsconfig.json`'s `include`.

  Everything stays in git history before the step-1 commit. Earlier rounds' `plans/*.md` keep their historical
  `eval/` references unchanged.
- **Code in `src/` that exists only for the harness:**
  - the exports of `applyFunnel` (`funnel.ts`), and of `ocrFindings` and `OcrComment` (`ocr-review.ts`): only eval
    imported them from outside their module, so they become module-private;
  - `hunt`'s unused `diff?` parameter (`hunt.ts:165-166`, "kept so older callers still type-check");
  - `hunt`'s no-units fallback planned for `eval/funnel.ts`. After this round `hunt` requires units.

  Checked and kept, because they have users in `src/`:
  - `devCredentials` (`dryrun.ts:139`);
  - `HuntTools`, `VerifyTools`, `ConsolidateTools`, `REVIEWER_CODEMODE` and `ReviewerTools` (registered in
    `server.ts`);
  - the CLI dry-run flags (`--dry-run`, `--local`, `--state`, `--show-prompt`, `--no-ai` …), which are developer
    tools, not eval paths.

Keep:
- `reviewerInput` and the `main` role (checks with `model: deep`);
- `TOLD_NOT_TO_REPEAT`;
- aggregate's same-location dedupe (`aggregate.ts:101-127`), which also fires in the funnel when consolidation is
  missing.

Config: `pipeline` (enum unchanged) and `lead` still parse. The removed-option block (`repo-config.ts:139-151`) adds
warnings for `pipeline: legacy` and `lead: true`. It runs on both the valid and the salvaged path.

Docs and comments to update:
- `docs/setup.md:99` (`| legacy`) and `:131` (the "quality eval" command line, removed);
- `src/atlas/README.md:16`: the atlas A/B "run `eval/run.ts` with and without atlas context" goes with
  `atlasContext`. The README says the context section was retired, and that a future A/B would come from pilot data;
- `src/config/repo-config.ts:25`: the `lead` comment cites `eval/RESULTS.md`. It becomes "Retired in round 4;
  parsed only to warn", with no `eval/` reference;
- `funnel.ts:8`, `models/index.ts:10`, `subagent.ts:161`, `admission.ts:2`;
- `tsconfig.json:19`: remove `"eval"`;
- `HANDOFF.md` (no `eval/` path may remain):
  - line 3: drop "Results: `eval/RESULTS.md` and `eval/results/`";
  - drop the whole "Eval highlights" section (`:48-62`), the self-review snapshot recipe included, since self-review
    runs stopped. In its place, one line: "Eval results, the eval harness and the self-review reports (run 1, run 2,
    fixer reports, the product audit, the round-3 and round-4 plan reviews) were deleted in round 4; they are in git
    history before the commit 'Retire legacy pipeline and evals' (e.g. `git show <that commit>^:eval/RESULTS.md`)."
    The highlight numbers worth keeping (PR #38 7/9, run 2's 74 min / ~$27) move into that line or the round-4
    entry;
  - open item 0 (`:66`) and the "How we review changes now" paragraph (`:95`): name the product audit without its
    path ("in git history");
  - open item 1 (`:78`): the unfixed run-2 mediums and lows are "in git history (run2-review.md)";
  - add the round-4 state: evals are gone, and quality is judged on the pilot.

## 4. Per stage: what changes

- **`prepare`** (`pipeline.ts:84-181`): builds the universe, including carried paths from `PrState.unreadPaths`, and
  calls `buildPlan`. A failure throws.
- **`ai` phase** (`review.ts:415-477`):
  - decides `forced` (§3.8). When `plan.size` is `tooLarge` and the review isn't forced, the per-unit stages are
    `skipped`;
  - a forced review runs its Opus conversations through a per-task limit of 1 (§3.8);
  - otherwise the stages dispatch from `expectedUnits`;
  - it stores `StageState`, `StageReads` and the OCR coverage in `Work`;
  - the consolidator runs with its budget (§3.7).
- **`hunt`:**
  - units plus slices, full-input keys, retry once, `reads`;
  - it requires units (the eval-only no-units fallback is removed with the harness).
- **Design:** packed source jobs, the four keys, `pool`, retry once, `reads`, and a state (off, skipped by triage or
  no source, failed, ran). The 7-finding cap is unchanged.
- **Checks:**
  - deterministic checks are unchanged;
  - LLM jobs are packed over units, with hits batched by characters, aux units, the shared pool, retry once, no
    check-level memo, `status`, `reads`, and per-check scanned files for `reread`.
- **OCR:** preview, manifest, the reason table and the timeout formula.
- **Consolidator:** the budget and group/final passes (§3.7).
- **Size policy and override:**
  - `parseCommand` reads `--force`;
  - `pull_request.labeled` and `unlabeled` events, with the sender's permission checked in the webhook;
  - `PrState.forceLabel`, and `force` on the pending review and on `ReviewInput`;
  - the per-task Opus limit (§3.8);
  - `Work.startedAt` for the actual cost.
- **Aggregate:** `reread` (§3.3).
- **Render:**
  - gaps (capped), the nudge with its estimate, and the too-large headline;
  - telemetry: units vs areas, graph availability, slices that were cut, OCR scope notes;
  - `notInPrompt` is removed.
- **`finish`:** `unreadPaths` (§3.3) replaces `aiCovered`.

## 5. What is reused

- `splitDiff`, unchanged: it already keeps an over-long line whole and never emits a header-only part. `sections` is
  exported.
- `fitDiff`: verifier only.
- From `areas.ts`: `fileWeights` (which already parses rename old paths), `generatedByHeader`, `isSkippable`,
  union-find concerns, `nameUniquely` and the stack nudge.
- `graphFor` and `buildImportGraph`, with its `resolveTs` and `resolvePy`, for the slices.
- `pool`; `runSubagent` with its failure rounds and memos.
- The verifier's `digest` for group keys.
- The repo-config removed-option block.

## 6. Decisions (with reasons) and what the user should decide

1. **Size by characters, 100k.** Prompt budgets are characters. Every reader fits with its extras (§3.2). Round 3's
   areas on this repo were 85–131k.
2. **Size policy (user decision).**
   - Nudge above 3 units; refuse above 8 unless forced.
   - 3 units ≈ 36 min / $10; 8 units ≈ 75 min / $27; forced 40 ≈ 12 h / $135 on one Opus slot.
   - This repo as one PR (9 units) would be refused unless forced.
3. **The ceiling refuses the whole AI review, never part of it.** The user's rule is "never a partial read because of
   size". The check run's conclusion never depends on size.
   - The `--force` command applies to its head only; the label persists while it stays.
   - Both count only from writers.
   - *User decision: confirm the label name `bumblebee:force-review`.*
4. **Carry unread paths forward instead of freezing `lastReviewedSha`.** This keeps strict per-file coverage without
   compounding re-reviews. *User decision: this changes what `lastReviewedSha` means ("reviewed up to here, except
   the carried paths").*
5. **Inventory failures throw.** Following the coordinator, a plan missing a path fails the review loudly. The risk:
   a section-parser bug on one odd path blocks that PR's check until it is fixed. That is accepted, because it is a
   bug we want to see.
6. **Units are atoms; design and checks pack.**
7. **Interface slices replace the blind pass.** The rev-1 pass couldn't read 402 boundaries in 40 turns, and it would
   cost a slot-wave on the critical path. Slices reach every hunter for free. No evidence was found that a single
   blind pass catches something the slices can't: its input was a subset of what the slices carry.
8. **OCR keeps one run.** Preview plus manifest give exact per-file coverage. The exclusion reasons are an allow-list.
9. **Rule-backed LLM checks read only units with hits**, matching `docs/checks.md:13,20`. A clean file still counts
   as re-read, through ast-grep. *User decision: this is a behaviour change for any team relying on the LLM reading
   hitless code.*
10. **Aux units only for checks aimed at skipped files.** Broad checks don't read lockfiles or generated files.
    *User decision: a `**/*` LLM check no longer reads generated/lock files.*
11. **The consolidator is budgeted at 600k**, run 2's proven single prompt. So within the ceiling it is one pass, as
    today. Group and final passes happen only above it (forced reviews).
12. **Fairness: a forced review takes at most one Opus slot** (and a pool of 1 on Sol), so it never fills the
    provider. There is no new scheduler. Within the ceiling nothing changes. *User decision: forced reviews then take
    about twice as long (forced 40 ≈ 12 h); "large" reviews of ≤8 units keep both slots, because a 1-slot limit would
    stretch them from ~75 min to ~2.5 h.*
13. **No old-checkpoint compatibility.** Nothing is deployed.
14. **Legacy first**, with `atlasContext` and the **whole `eval/` directory** deleted, results included (user
    decisions). This plan copies what it needs (Appendices A and B). Every "check on the next eval run" item is
    replaced by a model-free check or the pilot.
15. **Oversized concerns are still split in path order** (Muse M6.1 not taken). Path order keeps directories
    together. This repo's giant concern is `src/`, with imports across all its subdirectories, so any size cut
    crosses edges. The slices make those edges cheap context. Re-splitting by import BFS is a later refinement if the
    telemetry shows hunters missing boundaries.

## 7. Risks

- **The cost model is an estimate**, fitted to one run (run 2). Every review's telemetry records the actual Opus
  conversations, minutes and list price next to the plan's estimate, and forced summaries show both. The model is
  recalibrated from the pilot's first large reviews;
  the nudge's numbers come from it.
- **Inventory throw.** See decision 5.
- **Carried paths re-read whole files from the merge base.** That is more characters than the delta, but bounded by
  the unread set. If a file always fails (the model refuses it), it is named every push.
- **The OCR manifest and preview shapes** are taken from source plus old session logs. They are checked without a
  model in V12, and confirmed by the pilot's logged envelope keys.
  The parser tolerates missing parts, and falls back to the run status.
- **Interface slices are approximate:** they don't see DI, events, URLs or dynamic dispatch, and the graph is capped.
- **More Sol conversations on one ChatGPT account:** design 3 + checks 2 + OCR's own 4. Rate limits become
  `RetryLater` sleeps: slower, not wrong.
- **Rule-check and broad-check scope changes** (decisions 9 and 10).
- **Consolidation over the budget** loses cross-group merging of summary-only rows.
- **Fair share stretches a big review** to about twice its uncontended time while others are waiting.

## 8. Verify without model calls (throwaway scripts in the scratchpad, no tests)

The snapshot repo is built as in §2.1. Each script imports `src/` and runs with `node`.

- **V1. Plan.** At budgets of 100k, 50k and 20k:
  - the invariant holds (the three sets are disjoint and cover the universe);
  - every code path is in a unit;
  - each file's unit texts reassemble its body lines in order;
  - every unit is ≤ budget except single-long-line units;
  - the snapshot gives 9 units at 100k.

  Also: a forced `fileWeights` failure throws, and a fabricated section path mismatch throws.
- **V2. Pathological diffs.** Round 3's cases, plus:
  - a moved 300-line file with a 1-line edit: one rename section of about 340 characters in one unit;
  - a moved directory: units ≈ the edits, not the files;
  - a check matching an `exclude`d file: no aux unit;
  - an aux-only check on a lockfile: aux units, counted in the ceiling.
- **V3. Keys.** Three builds give byte-identical plans and keys. Editing one file changes only the keys of units
  holding it. Shuffled ast-grep hits give the same job keys.
- **V4. Coverage.** Fabricated `StageState`/`StageReads` and OCR fixtures (from the real session-log manifests) for:
  - all done;
  - AI off;
  - triage skip;
  - no source;
  - a rule check with 0 hits;
  - `tooLarge`;
  - 1 hunter unit failed;
  - OCR `too_large` read by the hunter, and not read by it;
  - an unknown exclusion reason;
  - the preview failed;
  - no manifest;
  - an OCR timeout manifest;
  - a design job spanning 3 units that failed;
  - a clean file under a rule check.

  For each, print the gaps, the rendered line (with the cap), `unread`, and the possibly-fixed set for a fake ledger.
  None of AI off, triage skip, no source, 0 hits or `tooLarge` may produce a gap.
- **V5. Slices.** On the snapshot: the per-unit slice sizes (expect ≤8k, about 5k mean), determinism, the
  "also crossing" tail at a 2k cap, Python and Go fixtures, and an incremental 2-commit range with edges to non-delta
  PR files.
- **V6. Size policy.**
  - The snapshot (9 units) is `tooLarge` at the default of 8, with the top-5 directories and the deletion share.
  - A 3-unit slice is `normal`, and a 5-unit slice is `large`, with the nudge text carrying the §2.2 minutes.
  - `BB_MAX_UNITS=0` turns the ceiling off; invalid values fall back.
  - Render the refused, large and forced summaries; the check conclusion comes from the gate alone.
  - `parseCommand("@bumblebee review --force")` gives `force: true`.
  - A fabricated `labeled` / `unlabeled` event pair through the router reducer sets and clears `forceLabel`.
- **V7. Check jobs.**
  - 1 small matching file in each of 9 units gives 1 job.
  - A `**/*` check gives 9 jobs.
  - A rule with 450 hits in one unit gives ⌈rendered / 40k⌉ jobs over the same diff, each prompt ≤ 145k.
  - Hits in 2 of 9 units give jobs over those units only.
- **V8. Carry-forward.** A fake `PrState.unreadPaths`, through `prepare`'s universe logic on a 2-commit range,
  gives carried areas diffed from the merge base. They are ignored on a full review.
- **V9. Legacy retirement.**
  - `rg 'aiReview|runLead|leadTurn|LeadDoc|leadConversationId|ocrPlan|batchGroups|reviewerInstructions|atlasContext|"batch"|"lead"|eval/'`
    over `src/`, `docs/`, `HANDOFF.md`, `tsconfig.json` and `package.json` shows no leftovers. Only the deletion note
    in the HANDOFF mentions eval, with no path. Earlier `plans/*.md` are exempt.
  - `test ! -e eval` holds.
  - A config with `pipeline: legacy` and `lead: true` gives the warnings on both the valid and the salvaged path.
- **V10. Fairness.** Timed fake `fn`s through the per-task limit and `Admission` with a cap of 2:
  - forced task A queues 20 calls and never holds more than 1 slot;
  - task B's call starts at once, on the free slot;
  - an unforced task uses both slots.
- **V11. Consolidator.** For synthetic finding sets of 8 and 40 units (72 per unit, rows rendered by `describe`):
  print the group count and the largest prompt, which must be ≤ 600k. 8 units must be one pass. Also measure the real
  rendered row size, to confirm the 1k-per-row estimate.
- **V12. OCR shapes, model-free.**
  1. `ocr review --preview --format json` (no LLM) on scratch repos: a normal file, a `.md`, a binary file, a deleted
     file, a path matched by `--exclude`, and a large single-line JSON (the case where Fable saw a hang). Record every
     `exclude_reason`, and check the 180 s timeout path.
  2. `ocr review --format json` on a range whose files are **all** excluded by type, with `HOME` pointed at an empty
     directory (no provider configured, so no model can be called). That captures a real 1.13.13 envelope: `status`,
     `manifest.terminal_state = skipped`, `coverage.excluded`. The user approved this run for phase 2.
  3. Run the parser over the 5 real `run_manifest` records in `~/.opencodereview/sessions` (1.13.6) and over the two
     captures above.
  4. Anything still unseen from a live review (the `failed` and `waived` entries in 1.13.13) is checked by the pilot's
     logged envelope keys.
- **Every commit:** `npx tsc --noEmit` and `npx biome check src` are clean.

## 9. Ordered checklist (phase 2, after an explicit go; one commit per item, tsc and biome clean)

1. **Retire legacy pipeline and evals** (§3.10): the whole `eval/` directory, with the reference fixes, in one
   commit with that title (the HANDOFF note points at it). V9.
2. **Size policy and override** (§3.8):
   - `--force` parsing;
   - label events and the webhook permission check;
   - `PrState.forceLabel`, and `force` on the pending review and `ReviewInput`;
   - the per-task Opus limit (unused until step 3).

   V10, and the command, label and router parts of V6.
3. **Plan core, as one commit** (Muse M9: these can't compile apart).
   - `diff-budget`: export `sections`.
   - `areas.ts`: pack by size, no cap, a `Map`.
   - `plan.ts`: inventory, renames, carried areas, units, invariant, aux units, `estimate`, nudge, `tooLarge`, and
     `envInt`.
   - `PrState.unreadPaths`.
   - `prepare` stores the plan.
   - The size classes and gate in the `ai` phase (refused, large and forced), with the summary lines for each.
   - The hunter and design read `plan.areas` paths as a stopgap until steps 4 and 5.

   V1, V2, V3, V6, V8.
4. **Hunter on units, with slices**: keys, retry, `reads`. V5.
5. **Design on packed units**: four keys, `pool`, retry, state and `reads`.
6. **Checks on packed units**: hits batched by characters, aux units, shared pool, retry, no check memo, `status`,
   `reads`. V7.
7. **OCR**: preview, manifest, the reason table, timeout, and pilot logging of the envelope keys. V4 (OCR cases),
   V12.
8. **Consolidator budget**: group and final passes. V11.
9. **Coverage**: `StageState`, `expectedUnits`, `planCoverage`, the capped render, `reread`, `unreadPaths` in
   `finish`, the nudge estimate and the too-large headline. V4.
10. **Docs**:
    - `docs/setup.md`: the env vars, the ceiling and its cost, the router slot, fairness, OCR coverage wording;
    - `docs/checks.md`: rule checks and broad checks vs skipped files;
    - the HANDOFF round-4 entry. The eval edits themselves are done in step 1.
11. **Final pass.** tsc and biome, V1–V12 on the final tree, and a short results note appended here.

## 10. Review responses

Each finding is marked **Taken** (where in this plan) or **Rejected** (with the evidence).

### Fable (2H 8M 6L)

| # | Response |
|---|---|
| H1 | **Taken.** §2.2 full cost model (hunter, verifier and consolidator, calibrated on run 2); consolidator budget §3.7; ceiling set by the user to 8, with `--force` and the label for bigger PRs (§0, §3.8); the nudge states the full estimate; V11. |
| H2 | **Taken.** The universe is `deltaPaths`; weights and diff failures throw; the run-time invariant throws (§3.1 steps 1, 2 and 6); an inventory failure never reaches `finish`. |
| M1 | **Taken.** Per-unit slices, no blind pass (§3.5). One incremental rule: delta ↔ all PR files. Telemetry only when a slice is cut. |
| M2 | **Taken** (option 1). Every plan diff passes rename old paths (§3.1 steps 2 and 5); a V2 moved-file case. |
| M3 | **Taken.** Units are atoms; checks and design pack (§3.2); V7 "9 small files → 1 job"; §2.2 counts check jobs. |
| M4 | **Taken.** Aux units only for checks aimed at skipped files; they count toward the ceiling (§3.1 step 7). |
| M5 | **Taken.** Preview for the expected set and exclusions; the manifest for completion; `waived` = not done; a reason allow-list; preview timeout and failure handling; fixtures from the real session manifests (§3.6). |
| M6 | **Taken**, simplified per the user's size policy: only forced reviews can run for hours, and they take at most one Opus slot (and a pool of 1 on Sol). Within the ceiling (≤ ~75 min) nothing changes. The router-slot hold time is stated (§3.8). |
| M7 | **Taken.** Stage states (§3.3): AI off expects nothing and carries nothing; a path in no unit is never reread; with `tooLarge` the verifier and consolidator run on non-AI claims and `ai.status = skipped`. |
| M8 | **Taken.** Retry once in the task (§3.4); carried paths bound the cost of a held-back file to its own size (§3.3). |
| L1 | **Taken.** No old-checkpoint path (§0, §3.4). |
| L2 | **Taken.** All the leftovers are listed in §3.10; `atlasContext` is deleted; V9's pattern is extended. |
| L3 | **Moot.** There is no cross pass and no new origin. |
| L4 | **Taken.** Top-5 by size, the deletion share, and "on the default branch" (§3.8). |
| L5 | **Taken.** `plan.budget` and `plan.version` are stored; `unitDiff` never reads the environment. Remainder units are accepted: packing them with other files would mix diff bases and break the one-area-per-concern rule, for a gain of under one conversation per huge file. |
| L6 | **Taken.** Floor raised to 30 above big4's 26 min, factor 3 per unit, a timeout fixture (§3.6). |

### Muse (5H 11M 8L)

| # | Response |
|---|---|
| H1 | **Taken.** Expected sets come from the stage state (§3.3); the V4 cases for AI off, triage skip, no source, 0 hits and `tooLarge` must give no gap. There is no cross pass, so the cross-pass cases are moot. |
| H2 | **Taken**, in a different form: per-file `unread`; AI off, zero code and `tooLarge` are defined; `lastReviewedSha` always advances and unread paths carry forward from the merge base (§3.3). |
| H3 | **Taken.** The universe is `deltaPaths`; the three-way classification is asserted; a section path outside the area is a build error; failures throw (§3.1). |
| H4 | **Taken.** As Fable H1 (§2.2, §3.7, §3.8, §6.2). |
| H5 | **Taken.** Packing for subset readers (§3.2); V7. |
| M1 | **Taken.** `reread` is defined per origin kind; ast-grep completion counts as a re-read; an empty scope is false; `TOLD_NOT_TO_REPEAT` and the deterministic fixed branch are kept (§3.3). |
| M2 | **Taken.** Keys hash tier, instructions and the full input; the memo precedence is stated; the re-pick behaviour is noted; missing `reads` is a bug, never done (§3.4). |
| M3 | **Taken.** A reason table for all of 1.13.13, unknown reasons are a gap, the unknown-manifest rule, and the file-level wording (§3.6). |
| M4 | **Taken.** Aux units are skipped-by-kind only, never `exclude`d; they count toward the ceiling (§3.1 step 7); V2 cases. |
| M5 | **Taken.** Construction is sized as the largest new item (§3.5); the graph limits are stated; incremental edges include non-delta PR files; dropping findings on unchanged files is a stated limitation; the 402 figure's script is described (§2.1). |
| M6 | **Taken** (2), **deferred** (1). Slices instead of a pass. The concern split stays in path order (§6.15, with the reason). |
| M7 | **Taken.** No compatibility (§0). |
| M8 | **Taken.** No line chunking; the invariant reads "≤ budget except single-long-line units" (§3.2); step 1 of rev 1 is removed. |
| M9 | **Taken.** Legacy first; plan core as one commit; the `tooLarge` gate is in step 3 (§9). |
| M10 | **Taken.** The prompt arithmetic is restated (§3.2); the hit list has a real cap by rendered characters; V7 asserts the prompt size. 100k is kept, with the context-window argument. |
| M11 | **Taken.** As Fable M6: forced reviews take one Opus slot; the router-slot hold is stated (§3.8). |
| L1 | **Taken.** `hunt.ts:253`. |
| L2 | **Taken.** Four design keys (§3.4). |
| L3 | **Taken.** The `--timeout` meaning is checked against `--help` and the kill deadline; the cap of 180 binds only above 50 units, which only a forced review reaches (§3.6). |
| L4 | **Taken.** `envInt` (§3.1). |
| L5 | **Taken.** Slices are inside `untrusted()`; the other-areas list is bounded (§3.5, §3.9). |
| L6 | **Taken.** The dedupe is kept with its reason; `leadConversationId`, `AiOutcome.prompts` and the `admission.ts:2` comment are removed; the removed-option warnings cover the salvage path (§3.10). |
| L7 | **Taken.** The gap line is capped; the rest goes to the check run (§3.3). |
| L8 | **Taken.** `expectedUnits` is shared by dispatch and coverage; OCR feeds coverage; slices are not stored; the base-branch wording; `areaId` is the area index and `huntAreas` counts areas (§3.3, §3.5, §3.8, §3.9). |
| Simplification | **Taken.** `PlanUnit` holds no text or ranges; packing; no compatibility; no chunking; legacy first. |

## Appendix A: the plan-review findings (from the deleted review files)

The full reviews are in git history at `7f57919`. Each line here is the finding as the reviewer stated it; the
answer is in §10.

**Fable**

| # | Finding |
|---|---|
| H1 | The 40-unit ceiling was sized on stage 1 only; the verifier (chunks of 8 claims, 2 at a time) and the consolidator (all findings in one prompt) grow with the PR on the same 2 Opus slots. Estimated about 236 Opus conversations, ~6 h and ~$130 at 40 units, and a consolidator prompt of megabytes. |
| H2 | A failed or short file inventory (`fileWeights(...).catch(() => [])`) gives an empty plan, and an empty plan reads as "everything was reviewed" and advances `lastReviewedSha`. |
| M1 | The cross-area pass is one conversation whatever the PR's size, and its map is mostly noise (75% of edges cross areas); per-unit slices would catch more for less. The incremental rule was specified twice, differently. |
| M2 | A renamed file is read as a wholly new file (a path-limited diff loses the rename pairing): a 300-line rename with a 1-line edit is 340 characters whole-range, 12,023 path-limited. A moved package would count at full size against the nudge and the ceiling. |
| M3 | Cutting LLM checks by unit fragments a narrow check into many small jobs and loses its cross-file view; checks × units become the critical path. |
| M4 | Aux units sit outside the ceiling, so a catch-all check on a lockfile or generated file is unbounded again. |
| M5 | The OCR mapping was written from source. Real 1.13.6 manifests have `selected`, `completed`, `reused`, `failed`, `waived` and no `excluded`. `ocr review --preview` (no LLM) gives `will_review` and `exclude_reason` per file. A preview of a 3 MB single-line JSON hadn't returned after 120 s. |
| M6 | A big review sits in front of every other PR on the 2 Opus slots for hours; pools larger than the provider cap make it worse. |
| M7 | The new `aiCovered` and "possibly fixed" rules are true on empty sets and undefined when AI is off; `tooLarge` didn't say whether the verifier and consolidator run. |
| M8 | One failed unit makes the next push review the whole range again, and a failed unit is never retried inside the task. |
| L1 | Old-checkpoint handling contradicts "nothing is deployed" and was incomplete. |
| L2 | Legacy leftovers: `docs/setup.md:131`, `atlas/README.md:16`, `leadConversationId`, `atlasContext`, the legacy-only ledger read, `RESULTS.md:44`. |
| L3 | Cross-area findings would share `ai:hunt`, so unit hunters would mark them "possibly fixed". |
| L4 | The too-large message didn't say what makes the PR big. |
| L5 | `unitDiff` must use the stored budget, not the environment; oversized files leave small remainder units. |
| L6 | Check the OCR timeout against the one measured run (big4: 1,568 s, already over the 25-min floor). |

**Muse**

| # | Finding |
|---|---|
| H1 | Expected sets ignore stages that legitimately don't run (AI off, design triage skip or disabled, a cross pass with no edges, `tooLarge`), which gives false "Not fully reviewed" lines. |
| H2 | The new `aiCovered` freezes `lastReviewedSha` for AI-disabled and empty reviews, and for one persistently failing unit. It is ambiguous whether it is per file or global. |
| H3 | Nothing guarantees the partition is complete: units came from weights, not the path inventory, and the patch parser can lose paths (binary or mode-only sections). |
| H4 | The ceiling and latency math counted stage 1 only (as Fable H1); the router slot is held throughout. |
| H5 | Subset readers (checks, design) inherit unit fragmentation: up to one conversation per unit. |
| M1 | `reread` was undefined where rule checks read only hit units; there is a vacuous-truth trap for paths in no unit; ast-grep completion is the real re-read. |
| M2 | Keys hashed only the diff slice, not the whole input; stage memos above `runSubagent` return whole outcomes first; old outcomes have no `reads`. |
| M3 | Unenumerated OCR exclusions (`secret_exclude`, `user_exclude`, …) were invisible; the unknown-manifest rule was missing; OCR's `completed` is a file-level claim. |
| M4 | Aux units could read repo-`exclude`d files, and they escaped the ceiling. |
| M5 | Building the cross-area map (names and uses per language) is the largest new-code item; the graph is capped; incremental edges were delta × delta only; findings on unchanged files get dropped; the 402 figure's script wasn't described. |
| M6 | Cheaper cross-area designs weren't weighed: re-split oversized concerns by sub-concern, or per-unit slices. |
| M7 | Old-checkpoint compatibility was half-built; drop it. |
| M8 | Line-chunking a long line (round-3 L2) would break `@@` counts and anchors; the header-only part is already fixed. |
| M9 | Checklist order: retire legacy first; plan steps 2, 3 and 5 can't compile apart; the `tooLarge` gate came too late. |
| M10 | The prompt arithmetic behind 100k didn't hold: today's check prompt is about 122k, and the hit list wasn't really capped at 50k. |
| M11 | No cross-PR fairness story. |
| L1 | Hunter key citation: `hunt.ts:253`. |
| L2 | The design key table was ambiguous: four distinct keys exist. |
| L3 | OCR `--timeout` semantics weren't verified; the cap only binds above 50 units. |
| L4 | New env vars need validation. |
| L5 | Cross-area input must be wrapped in `untrusted()` and bounded. |
| L6 | More legacy remains: the aggregate dedupe (it fires in the funnel too), `leadConversationId`, `AiOutcome.prompts`, the `admission.ts:2` comment, and the removed-option and salvage paths. |
| L7 | Gap rendering can blow the summary budget. |
| L8 | Loose ends: OCR input to `planCoverage`; dispatch and coverage must share one expected-set function; stored interfaces; "exclude on the default branch"; `areaId` vs parts. |

## Appendix B: numbers copied from the deleted `eval/` files

| Source (deleted) | Numbers this plan uses |
|---|---|
| `eval/results/self-review/run2-review.md`, HANDOFF | Self-review run 2 of this repo: 8 areas; 311 claims checked (255 confirmed, 39 unverified, 16 refuted); 29 hunter findings; 266 duplicates merged; 24 inline; about 572 open findings; **74 min, ~$27 list price**. Calibration: 39 claims and ~72 findings per unit. |
| `eval/results/funnel4-pr38.json` | PR #38, 2 runs: verifier $2.443 and $2.449 for 7 conversations each (50 claims), so **~$0.35 per chunk**; hunter **$0.361 and $0.612** for one conversation; consolidator $0.171 and $0.195; 439 s and 470 s per run. |
| `eval/results/funnel-big4-sol62.json` | Big4 PR: OCR stage **1,568 s** (8.2M tokens); the stage-1 wall time was 1,568 s. |
| `eval/results/self-review/r3-product-review2.md` | Round-3 M3: no ceiling on parts after `splitDiff`; LLM check jobs run one after another; the 50k match reserve is taken for any match. M1 (index keys vs. ast-grep order) was fixed by sorting and `jobKey`. |
| `eval/RESULTS.md:44` | The lead pass: +1/20 recall for about +70% cost, kept as opt-in. Reversed in round 4. |


## Implementation (phase 2): deviations and results

Commits on `abhishekvash/r4-review-plan`, one per checklist step:

| Step | Commit |
|---|---|
| 1. Retire legacy pipeline and evals | `24f4d42` |
| 2. Size override (`--force`, label, per-task limit) | `513d42a` |
| 3. Plan core | `ac4ef73` |
| 4. Hunter on units, with slices | `4ba5c28` |
| 5. Design on packed units | `baf4373` |
| 6. LLM checks on packed units | `cdd00e7` |
| 7. OCR coverage | `23fdfe3` |
| 8. Consolidator budget | `48ced01` |
| 9. Coverage | `1e694c7` |
| 10. Docs | `29349c8` |

### Deviations (decided during implementation)

1. **Atlas leftovers (step 1).** `history.ts` and `spikes/m8/context.ts` went with `atlasContext`, which was their
   only user. `blastRadiusContext` and `whoUses` stay, because `spikes/m8/structure.ts` still uses them (spikes are
   type-checked).
2. **The command names who forced the review (step 2).** `PendingReview.force` and `ReviewInput.force` hold the
   commenter's login, not `true`, so the forced summary can say who forced it. A writer's label on a closed or draft
   PR is recorded but queues nothing.
3. **Prepared (step 3).** `Prepared.deltaPaths` now includes the carried paths, so every stage and "possibly fixed" sees
   them. `Prepared.carriedPaths` names them. `plan.graph` records whether the import graph was built.
4. **OCR doesn't read carried paths.** OCR reviews `deltaFrom..head`. A carried (previously unread) path outside that
   range isn't in OCR's preview, so OCR isn't expected to read it; the hunter reads it whole.
5. **Expected sets are computed in two places, from the same plan.**
   - The hunter's and design's are recomputed in `planCoverage` from the plan (code units and source units).
   - A check's expected set is the units its jobs were built over (`checkJobs`), reported back as `reads`.
   - So dispatch and coverage share their source rather than calling one `expectedUnits` function.
6. **A rule-backed LLM check with 0 matches** records the files ast-grep scanned, so its clean files count as re-read
   ("possibly fixed"). The plan's rule assumed it; the code needed it explicitly.
7. **Gaps name only the files the stage reads:** source files for design, the check's matching files for a check.
8. **`checks.failed`** lists only checks that couldn't start (missing rule, ast-grep error). A job that failed after its
   retry is a coverage gap (`ChecksOutcome.incomplete` holds the detail). **Design `degraded`** is now only an index
   or search note, shown in the telemetry.
9. **V12 step 2.** OCR refuses to start without an endpoint, even with an empty `HOME`. The capture therefore set
   `OCR_LLM_URL` to an unreachable local port (`127.0.0.1:9`), so no model could be reached.
   - The scratch range also held a reviewable JSON, so OCR tried that endpoint and recorded a real `failed`
     (`provider`) entry. That made a more useful 1.13.13 fixture than an all-excluded one would have.
10. **The OCR preview doesn't apply OCR's size gate.** A 300k single-line JSON shows `will_review: true` in the preview.
    So `too_large` is taken only from the review manifest's `excluded` list, which the parser and coverage handle.
    That preview took about 27 s of CPU; the 180 s timeout covers it. A preview failure falls back to the manifest.
11. **Consolidator group passes** run 2 at a time. A forced review's per-task limit still makes them one at a time.

### Verification (model-free; scripts in the session scratchpad)

Every step passed `tsc --noEmit` and `biome check src`. On the final tree:

- **V1. The plan on this repo as one PR.**
  - Budgets of 100k, 50k and 20k give 9, 18 and 48 units.
  - All 92 files reassemble exactly from their units, and no unit is over budget.
  - A bad range throws, and a path that is in no unit throws.
- **V2. Pathological diffs.**
  - A moved file with a 1-line edit is a 535-character rename section.
  - A moved directory of 5 × 300-line files totals 1,070 characters.
  - A 30k-line file is 15 parts of at most 99.9k characters.
  - A 300k single line is over budget by that line only.
  - A lockfile check gets an aux unit; a check whose files are all `exclude`d gets none.
- **V3.** Three builds give byte-identical plans and unit hashes.
- **V4. Coverage.** AI off, triage skip, no source files, a 0-hit rule check and a refused review give **no** gaps.
  - The failure cases give capped gap lines.
  - `unread` lists only the files neither the hunter nor OCR read.
  - "Possibly fixed" follows the per-path re-reads (a file whose rule-check unit failed isn't re-read).
- **V5. Interface slices.**
  - 8 of 9 units get a slice: mean 7.0k characters, at most 7.5k.
  - The slices are deterministic.
  - With a 2k cap, the "also crossing" tail names the cut edges by file pair.
  - An incremental range lists 66 edges to PR files outside the delta.
  - TS, Python and Go name extraction work on fixtures.
- **V6. Size policy.**
  - This repo (9 units) is `tooLarge`, with its top directories.
  - A 3-unit slice is `normal`. `BB_MAX_UNITS=0` gives `large`.
  - The large, refused and forced lines render; the forced line shows the 1-slot estimate and the actual time and cost.
  - `--force` parses, and the label and unlabel events set and clear `forceLabel`.
- **V7. Check jobs.**
  - One small file in each of 9 units → 1 job.
  - `**/*` → 9 jobs.
  - 450 matches in one unit → 3 jobs, the largest prompt about 141.6k.
  - Matches in 2 units → 2 jobs.
- **V8.** A carried file gets its own area, diffed from the merge base and read whole.
- **V9.** No legacy or `eval/` references remain, except the HANDOFF's deletion note. The `pipeline: legacy` and
  `lead: true` warnings appear on both the valid and the salvaged config path.
- **V10.** A forced task never holds more than 1 slot, another task starts at once on the free slot, and an unforced
  task uses both slots.
- **V11. The consolidator.**
  - 8 units × 72 findings is one pass of 522k characters (rows average 907 characters).
  - A forced 40 units is 5 groups, the largest 589k, under the 600k budget.
- **V12. OCR shapes.**
  - The real preview reasons seen: `unsupported_ext`, `user_exclude`, `deleted`, `binary`.
  - A real 1.13.13 envelope (`manifest.coverage` with `failed: provider` and `excluded`) and five real 1.13.6
    manifests parse.
  - Every reason-table case maps as specified.
