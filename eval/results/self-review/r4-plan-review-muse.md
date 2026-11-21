# Review of `plans/r4-review-plan.md` (one review plan per PR)

Read-only review against the code at `7535f86` (plan cites `006951f`; only plan files changed between them).
Method: read every file the plan cites; reproduced §2's numbers with the repo's own `fileWeights`/`planAreas`/
`buildImportGraph`/`prDiff` on the §2 snapshot definition; ran `splitDiff` on a 300k single line; checked the
installed `ocr` 1.13.13 (`--help` text and JSON field names in the binary; no review run). No models called.

Verdict: the direction is sound and §1/§2 are accurate (see "Checked and sound"). The gaps are in the coverage
semantics at the edges (stages that don't run, `aiCovered`, partition completeness), in whole-PR stage scaling,
which the ceiling math ignores, and in subset-reader fragmentation. 5 high, 11 medium, 8 low.

## High

### H1. Coverage "expected" sets ignore stages that legitimately don't run — false "Not fully reviewed" (§3.2, §3.3)
The §3.2 table makes expectations unconditional: hunter every code unit, design every `source` unit, cross "ran
once, when there are 2 or more areas". The code has many legitimate no-run states the plan never folds in:
- AI off (`task.input.aiEnabled && p.base.config.ai`, `src/durable/tasks/review.ts:442`): hunter/OCR never run,
  checks return "(skipped: AI disabled)" (`src/review/checks.ts:226-229`). As written, `planCoverage` reports every
  unit as a gap on every bot/`ai: false` PR.
- Design triage can skip the whole review (`src/checks/design/task.ts:305-306`), design disabled by config/`ai: false`
  (`task.ts:285`, `review.ts:923-924`), no `OPENAI_API_KEY` → degraded-not-run paths. Today these produce no coverage
  line; under §3.2 they'd report "design: 0 of N areas" forever.
- Cross-area: §3.4 runs it only with "at least one cross edge or changed export", but §3.2 expects it with ≥2 areas.
  A PR with two truly independent areas gets a permanent gap. Same clash when the import graph build fails
  (`graphFor` failures are swallowed, `src/review/pipeline.ts:149`, `src/atlas/context.ts:31`): no edges known, cross
  skipped, gap reported — or worse, not distinguishable from "no edges exist".
- `tooLarge`: all units are expected and none read, so the gap machinery duplicates (and could dwarf) the §3.6
  headline unless explicitly suppressed.

Change the plan: define expected sets per stage as a function of that stage's outcome state
(`ran | skipped-by-design(reason) | disabled | failed-to-start`), not of the plan alone. `readersOf`/stage dispatch
must take the same state. Add V4 cases: ai off, triage skip, cross with 2 areas/0 edges, graph unavailable,
`tooLarge` — none may emit a "Not fully reviewed" gap (tooLarge emits only its own headline).

### H2. The new `aiCovered` rule breaks disabled/empty reviews and can freeze `lastReviewedSha` (§3.3)
Today (`review.ts:737-740`): covered unless the AI review or hunter *failed*; a partial advances on purpose ("most
files were reviewed"). Note AI-disabled yields covered=true (`funnelOutcome` status `"disabled"`,
`src/review/funnel.ts:289-299`), so incremental reviews work for bot PRs. §3.3's "true only when every code unit
was read by the hunter, or every file in it was read by OCR":
- AI disabled → nothing read → never covered → `lastReviewedSha` never advances (`review.ts:755-762`); every push
  re-deltas from the old SHA until the >50% fallback makes it a full review (`pipeline.ts:119`). Same question for
  zero code units (lockfile-only PR): vacuous truth must be defined.
- One persistently failing unit (a file the model refuses/errors on) plus OCR excluding one of its files by type
  (e.g. `.md`, `unsupported_ext`) → never covered → every subsequent push pays a growing/full re-review, indefinitely.
  The plan reverses an explicit existing trade-off without discussing this livelock or its cost.
- The sentence is also ambiguous: global-or (hunter complete OR OCR complete) vs per-file-or. Only per-file makes sense.

Change the plan: covered = AI disabled/skipped-on-purpose, OR zero code files, OR every code *file* read by hunter
or OCR (state it per file). Then address the freeze: e.g. advance `lastReviewedSha` but carry the uncovered paths
into the next delta (`deltaPaths ∪ uncovered`, analogous to `revertedPaths` plumbing in `pipeline.ts:122-125`), so
strictness doesn't compound into full re-reviews. Whatever rule is chosen, spell out the repeated-failure case.

### H3. Nothing guarantees the partition is complete — units come from `fileWeights`, not the path inventory (§3.1)
The guarantee "every reviewable changed line is in a unit" rests on weights. Two holes:
- `prepare` swallows weight failure: `fileWeights(...).catch(() => [])` (`pipeline.ts:142`). Empty weights → plan
  with 0 units → `planCoverage` expects nothing → green "every reviewable changed line was read" while nothing was
  read. (Today the same failure makes the hunter skip, but coverage is not yet claimed per-unit; the plan turns it
  into a false guarantee.)
- Unit `paths` come from the patch parser (`pathOf`, `src/review/diff-budget.ts:33-41`), which the codebase already
  distrusts for exactly this: `changedPathsOf` exists because the parser "can't lose a path with spaces whose diff
  has no ---/+++ lines (binary or mode-only changes)" (`pipeline.ts:23-25`). A binary/mode-only section can yield
  `"?"` or a wrong path, so per-path machinery built on `unit.paths` (OCR mapping, `reread`, hit homing) can claim
  coverage for a file that is in no unit's path list.

Change the plan: `buildPlan` takes `deltaPaths` as the authoritative inventory and asserts every delta path lands in
exactly one of {code unit, aux unit, skipped}; on mismatch it throws (fail-closed, like the config-SHA rule at
`pipeline.ts:136-138`) rather than planning around the hole. Reconcile `unit.paths` against area paths; a section
whose parsed path matches no area path is a build error, not a silent `"?"`. Add both to V1 (they are not snapshot
properties — the snapshot's weights work).

### H4. The ceiling and latency math count stage 1 only; verifier and consolidator scale with the same PR (§0, §2, §3.6)
§2's table stops at "Stage-1 Opus". But stage 2/3 run on the same 2 `claude-code` admission slots
(`src/models/admission.ts:82`) and grow with unit count:
- Verifier: chunks of 8 claims, `PARALLEL = 2` (`src/agents/verify.ts:173-174`), each a full Opus conversation,
  plus a possible rerun per chunk (`verify.ts:281-299`). Run2's 311 claims ≈ 39 chunks at 8 areas; a 40-unit PR at
  similar density is ~150–200 chunks — hours more, uncounted.
- Consolidator: ONE conversation whose input lists every surviving finding at ~1.2k chars each
  (`src/agents/consolidate.ts:109-111,208`), with no cap or chunking. Run2 already left 572 open findings at
  8 areas (HANDOFF); at 40 units the prompt plausibly exceeds context and consolidation fails (there is a graceful
  fallback, `consolidate.ts:303`, but the plan doesn't mention relying on it, and duplicate-merging is then lost
  exactly when duplicates — hunters + cross + OCR — are most numerous).
- The user approved 40 units on the "stage 1 already takes about 3 h" rationale (§0). Whole-review wall clock is
  materially more, and the router slot (1 of `BB_MAX_REVIEWS`, default 4, `src/config/env.ts:19`) is held throughout.

Change the plan: add stage-2/3 rows to §2's scaling table (claims/unit and findings/unit rates from run2), state
what happens when the consolidator input won't fit (chunk it by area with a final merge, or cap by unit count and
say consolidation is best-effort above N findings), and re-derive the 40-unit ceiling from whole-review cost — or
explicitly note the approval was on stage-1 numbers.

### H5. Subset readers inherit unit fragmentation: sparse checks/design pay up to one conversation per unit (§3.2, §4)
Units partition *all* code. Checks and design read filtered subsets (matching/source sections). Today each packs
its own subset into 120k/150k parts (`checks.ts:244-245`, `design/task.ts:358`). Under the plan, a check matching
one small file in each of 40 units runs 40 conversations with tiny diffs (plus full prompt overhead each), where
today it might run 1–2. Same for design on PRs whose source files are a thin slice of each unit. §2's counts
("1 job per matching LLM check" per unit) acknowledge the multiplier but never compare against today's packed
parts — on non-source-heavy PRs this is a large cost regression and works against the round's anti-explosion goal.

Change the plan: let subset readers *merge* filtered sections from consecutive units up to the budget (never split
a unit's subset, so the coverage invariant holds), recording `reads` for every unit included. Content keys already
hash the actual prompt text (`jobKey`, `checks.ts:86-94`), so durability is unaffected. Keep the hunter (full-unit
reader) at one conversation per unit. Add a V7 case: check matching 1 file in each of 9 units → jobs ≈ packed
count, not 9.

## Medium

### M1. "Possibly fixed" (`reread`) is undefined exactly where rule checks change behaviour (§3.2, §3.3)
§3.3: "`check:x` holds when every unit of x holding the path was read." Combined with §6.6 (rule checks read only
units with hits), a file that went *clean* sits in a unit with no hits, which is never read — so under one reading
its finding can never become possibly-fixed; under the vacuous reading ("every expected unit", empty set → true) it
becomes possibly-fixed even if the check never ran on that file. The truth is available and stronger: ast-grep
scanned every matching file (`checks.ts:157-163`); absence of hits *is* the re-read, which is why today a 0-hit
rule check still earns `ranOrigins` (`checks.ts:220-224`). The same vacuous-truth trap applies to `ai:hunt` for a
path in no unit (e.g. it became header-generated — `generatedByHeader` only re-checks files with ≥200 added lines,
`areas.ts:49`, so classification can change between pushes).
Change the plan: define `reread` per origin kind, requiring (a) the origin actually ran, (b) the path was in its
scope this run, (c) for rule checks, ast-grep completion over the file counts as read; empty unit set → false.
Keep `TOLD_NOT_TO_REPEAT` exclusion (stated in §3.8 but not connected to `reread`) and keep `reranOrigins` feeding
the deterministic-check *fixed* branch (`aggregate.ts:180-182`), which §4's "deterministic checks keep
checkCoverage" understates. Add the clean-file case to V4/V7.

### M2. Durable-key story doesn't match the actual memo layers (§3.7)
Three mismatches:
- Keys hash only the diff slice ("a key must name its input"). Real input also includes title/body(8k)/commits,
  other-area lists, `reviewMd` in instructions, exclude hint, and the picked model/route (design picks once,
  `task.ts:333`, and its memoized conversation keeps that model across a retry that re-picks). Task-scoping and the
  checkpointed `Prepared` freeze most of these *within* a task, so this is mostly not-worse-than-today — but the
  plan oversells the guarantee. The cross-area key (`hunt-x-${sha(input)}`) hashes "input" while hunter keys hash
  diff text; pick one rule. Cheapest correct version: hash the full rendered input + instructions hash — it costs
  nothing extra since `unitDiff` already recomputes text.
- Per-unit keys rarely get to act: `stage()` memoizes whole stage outcomes unless status is `"failed"`
  (`review.ts:140-152`). A *partial* hunt (`hunt.ts:317`) and a *degraded* design (`task.ts:516-518`) are stored, so
  an ai-phase rerun never retries their failed units — content keys or not. `runChecks` outcome has no `status`
  field at all, so `stage("checks")` memoizes it even with failed jobs. The plan's "Keys follow the new text, so
  there is no stale answer" (§7) is true at `runSubagent` level, but the stage memo above it returns the old whole
  outcome (including old `reads`) first. The plan should state this precedence explicitly and decide whether failed
  *units* inside a partial stage should be retryable on phase rerun (today: no) — it's a coverage-relevant choice,
  not a detail.
- Mid-task upgrade: old `stage:*` memos hold old-shaped outcomes (no `reads`). `planCoverage` must treat missing
  `reads` as unknown, never as done. Unstated.

### M3. OCR coverage mapping makes unenumerated exclusions invisible (§3.5)
"Expected: files OCR selected" means any excluded file except `too_large` produces no signal — including
`secret_exclude` (listed in §3.5's own enumeration, then ignored in the decision), `user_exclude` for files our own
plan considers code (OCR's `--exclude` only carries repo `exclude`, `funnel.ts:62`, but OCR's rule file can add
excludes), and any reason the "…" hides. The installed binary confirms these reason strings exist but the plan
never enumerates the full set from OCR 1.13.13. Also unspecified: how "unknown" (missing manifest) feeds
`aiCovered`/`reread` (must be not-covered, not silent-true), and that `completed` is a *file-level* claim by OCR —
the summary's "every reviewable changed line was read" then rests on OCR's internal grouping honesty plus the
hunter, which should be said plainly instead of implying line-level verification of OCR.
Change the plan: a classification table for *every* `exclude_reason` in 1.13.13 → gap / scope / named-note, with an
"unrecognised reason → gap" default (fail closed, the pattern used elsewhere, e.g. `checks.ts:150-153`). State the
unknown-manifest rule for `aiCovered`/`reread`.

### M4. Aux units: two ways they defeat their own purpose (§3.1 step 5–6, §3.6)
- `plan.skipped` includes repo-`exclude`d files (`isSkippable` folds in `exclude`, `areas.ts:37-39`; prepare passes
  generated+exclude, `pipeline.ts:161`). If aux units are built for "a skipped file a check matches", a check would
  read `exclude`d files that today are filtered before checks ever see them (`review.ts:428`) and that
  `docs/setup.md` promises are "never reviewed or reported on". Aux eligibility must be skipped-*by-kind*
  (generated/lock/build) minus excluded-by-config; the plan must say so in the type, not only in prose.
- Aux units don't count toward `BB_MAX_UNITS` ("code units > 40") but §3.6 skips LLM checks entirely when it trips.
  Conversely 10 code units + 300 aux units (a `**/*` check over many generated files — they are in `deltaPaths`
  today, `checks.ts:142`) runs unbounded check jobs under the ceiling. Count aux units in a job ceiling, or count
  total jobs, and reconcile "not counted but killed".
Add V2/V6 cases: check matching an `exclude`d file gets no aux unit; aux-heavy PR trips the ceiling.

### M5. Cross-area map: construction cost and edge scope are understated (§3.4)
- The atlas graph carries file→file edges only — no symbol names (`ImportGraph`, `src/atlas/structure.ts:18`; the
  import regexes capture module specs, `:13-16`). Names + use lines need new per-language import-clause parsing
  (aliases, namespace/default/re-export barrels, Python `import mod`, Go package names ≠ directories) and a
  use-scan of every changed source file at head. §4 step 4 budgets this as "uses the atlas graph". It is the
  largest new-code item in the round; size it as such.
- The graph itself is capped: first 20,000 source files, files >500k skipped (`structure.ts:150-154,174`), TS/JS/
  Py/Go only. On a monorepo the map is silently partial. §3.4's telemetry ("X of Y interfaces listed") measures
  only the 60k cap, not graph completeness.
- Edges are delta×delta (the `prepare` pattern filters both ends to `deltaPaths`, `pipeline.ts:152-157`). On an
  incremental review, the riskiest new boundary is delta ↔ code reviewed in earlier pushes (and ↔ unchanged
  callers); §3.4's "only edges where one side is in the delta" sounds like it includes those but the plan's graph
  has no such edges, since areas contain only delta files. Decide: include one hop to non-delta PR files in the
  map (cheap: graph already has them), or state the limitation.
- Findings anchoring on *unchanged* files are dropped by the hunter machinery the pass reuses
  (`changed.has(path)` filter, `hunt.ts:195,282`, where `changed` becomes unit/delta paths). A cross-area defect
  whose natural anchor is the unchanged call site vanishes silently. The plan must say whether cross findings are
  filtered to delta/PR paths and accept or fix the loss.
- §2's "402 cross-area symbol uses, 25,090 characters" can't follow from the listed script inputs
  (`fileWeights`, `buildImportGraph`, `planAreas`, `splitDiff` — none extracts names/uses). Either more script
  existed (say what it did) or the number is softer than presented. I reproduced every other §2 number exactly;
  this one is unverifiable as written and it's the number that justifies the pass.

### M6. Cheaper cross-area designs the plan doesn't weigh (§3.4)
Per-area hunters are already instructed to hunt cross-file contracts and told to grep across area boundaries
(`hunt.ts:96-98,236`). The plan's own measurement says 199/264 edges cross areas — largely an artefact of splitting
the giant `src` concern *alphabetically by path* (`areas.ts:183-197`). Two cheaper moves get at the same bugs:
(1) split oversized concerns by sub-concern (re-run union-find on directory depth +1, or greedy BFS over import
edges) instead of sorted paths — fewer cross edges, smaller map, better hunter focus, no extra conversation;
(2) give each hunter its own area's slice of the interface map (edges touching its files) — scales with units, no
60k cap, no extra Opus conversation on the critical path. The standalone blind pass may still be worth it, but the
plan should compare against these and justify the extra conversation, especially since at 40 areas one conversation
with `maxTurns 40` and a capped map covers a shrinking fraction of boundaries while costing a full hunter slot-wave.

### M7. Old-checkpoint compatibility is half-built; consider dropping it (§3.1, §4 step 5)
The plan handles a checkpoint resumed at ai-phase entry, but not: a task already in `publish` (Work has `ai/checks/
design/funnel`, no `reads`/gaps — publish needs plan+reads for `reread` and render), or old `stage:*` memos (M2).
Also the fallback-built plan must be persisted back into `Work.prepared` at ai-phase `saveWork` or publish rebuilds
a *second* plan (deterministic, but then index stability rests on build determinism, contradicting §6.9's
"checkpointed" rationale). Since no server is deployed yet (HANDOFF open item 3), the only old checkpoints are on
dev state DBs. Simplest consistent choice: no compat — `Prepared.plan` required; an old task fails its phase and
`guarded` closes its check run as an infrastructure error (`review.ts:264-344`), which is honest and fail-closed.
If compat is kept, the plan must cover publish and stage memos too. Either way, decide explicitly; half-compat is
the worst option.

### M8. The L2 "fix" would break line anchoring; half of it is already done (§7, §9 step 1)
I ran today's `splitDiff` on a 300k single line at a 100k budget: 2 parts, the line intact in a 300,081-char part
with correct `@@ -0,0 +1,1 @@`, the next line in part 2 as `+2,1`. No header-only part is emitted
(`emit` guards empty bodies, `diff-budget.ts:154,177`) — checklist step 1's "don't emit a header-only part" is
already true; the plan appears to carry r3's L2 text without rechecking the fixed code. The remaining half —
chunking the line across parts with a continuation marker — makes one new-file line occupy *k* body lines, while
`emit` recomputes `@@` counts from body lines (`diff-budget.ts:155-169`); any chunking either falsifies the header
counts or shifts every later anchor in that part. Budgets here are soft (nothing enforces a hard prompt cap; the
model context is the real limit), so a single over-budget unit holding one huge line is the *correct* trade.
Change the plan: drop line-chunking; state the invariant as "every unit ≤ budget except a unit holding a single
line longer than the budget", and fix V1's assertion accordingly.

### M9. Checklist ordering works against itself (§9)
- Legacy retirement is step 12, yet steps 6–10 must keep the legacy branch alive through hunter/coverage/render
  changes (render-from-gaps has no gaps on the legacy path; `aiCovered` interacts with legacy origins). Retiring
  legacy first is independent of the plan work and shrinks every later step. Move step 12 to the front (after
  step 1), with its V9.
- Steps 2/3/5 can't each be "one commit, tsc clean": step 2 changes `planAreas` packing to a `size` map that only
  `buildPlan` (step 3) can supply, and step 5 rewires its only caller. Merge 2+3+5 or make the size input optional
  with a temporary default, and say so.
- `tooLarge` enforcement is step 11, after stages switch to uncapped units in steps 6–8: interim commits re-open
  exactly the M3 explosion the round exists to close. Harmless pre-deployment, but the plan should note it or pull
  the gate into step 5 (it's a three-line branch once `plan.tooLarge` exists).

### M10. Prompt-size arithmetic behind 100k doesn't hold (§0, §3.2, §6.2)
"The smallest reader is the LLM check: unit plus a hit list of up to 50k gives 150k, today's design budget." But
today's check prompt segment is 70k diff + hit list ≈ 122k (the 120k budget *includes* the reserve,
`checks.ts:98-100,245`), and the hit list is not hard-capped at 50k: 200 hits × (200-char excerpt + `file:line: `
with unbounded path length, `checks.ts:270-272`) is ≥52k and grows with path length. So the plan's check prompts
(~152k+) are ~25% *larger* than today's, justified by equating them to design's 150k *diff* budget — a different
tier's number that itself excludes persona/principles/tool output. If 150k is safe for the check tier because of
its context window, argue that directly; or batch hits by rendered chars (not fixed 200) so the cap is real; or
size units at ~70k. V7's "450 hits → 3 jobs" should assert rendered prompt size, not just job count. (Related:
hunter prompts also carry title/body/commits/other-area lists on top of the 100k; commits are bounded at 4k,
`workspace.ts:236`, body at 8k, `hunt.ts:243` — fine, but §6.2's "every stage reads a whole unit in ≤150k" should
count them.)

### M11. No cross-PR fairness story (§3.6)
"Admission is unchanged" is not a fairness argument. Admission caps are global (2 Opus slots for everything,
including replies on the `main`/`reply` roles) while up to 4 reviews run concurrently. A 40-unit PR enqueues hunter
conversations continuously (pool 4), then ~200 verifier chunks, and holds its router slot through durable
`RetryLater` sleeps (`review.ts:273-280`) and up to 6×30 min OCR quota waits (`funnel.ts:38-39,67-76`). FIFO
waiters in `admission.with` (`admission.ts:186-215`) keep this from being total starvation, but small PRs and
interactive replies queue behind waves of one big PR for hours, and 1 of 4 review slots is parked meanwhile. The
plan should at least state this and pick a stance (accept; or e.g. per-task in-flight share when the queue is
contended; or note `BB_MAX_REVIEWS` interplay in setup docs). "Admission slots are the real concurrency bound"
answers a different question than the brief asked.

## Low

- **L1. One wrong citation.** Hunter key is at `hunt.ts:253`, not `:256` (§1). Everything else spot-checked in §1
  (over 40 citations) is exact.
- **L2. Design key table is ambiguous enough to implement wrong (§3.7).** Today there are four distinct keys —
  conversation memo, `:result` memo, `:failed:N` markers, requestId (`task.ts:387-397`). The table's single
  "`memo design:${sha}`" collapses the first two; implemented literally they'd collide (conversationId number vs
  result object). Spell out all four derived keys.
- **L3. OCR `--timeout` scaling rests on an unverified meaning (§3.5).** `ocr review --help` calls it a
  "concurrent task budget in minutes", not clearly a whole-run budget; Bumblebee *also* derives its kill deadline
  from it (`ocr-review.ts:177`). Scaling by units may mostly matter via the kill deadline. Verify semantics before
  fixing the formula; note the 180 cap is unreachable at the 40-unit ceiling (3×40=120), so it only binds with
  `BB_MAX_UNITS=0`.
- **L4. New env vars have no validation spec (§3.6).** Follow the existing guarded pattern (`HUNT_PARALLEL`,
  `hunt.ts:148-151`): `BB_PLAN_CHARS`/`BB_MAX_UNITS`/`BB_CHECK_PARALLEL` with NaN/0/negative must fall back, not
  reach `splitDiff`/pools.
- **L5. Cross-area input hygiene and size (§3.4).** The map and area list are PR-controlled strings; existing code
  wraps all such material in `untrusted()` blocks (`hunt.ts:236-246`) — the plan should say the cross pass does
  too. And "area list (name, files)" uncapped breaks the ≤80k input claim at 40 areas; hunters truncate to
  12 files/area (`hunt.ts:227`) — adopt a similar bound.
- **L6. Legacy-removal list misses some remains (§3.8).** Decide explicitly: the legacy same-location dedupe in
  `aggregate` (`aggregate.ts:101-127`) — it also fires in the funnel when consolidation is absent/failed, so it is
  not obviously dead; `PrState.leadConversationId` (`docs.ts:63`, `router.ts:103`) — a stored-doc field, removing
  the LeadDoc family doesn't touch it; `AiOutcome.prompts` + its sink (`pipeline.ts:214`, `review.ts:494`);
  `admission.ts:2` comment. Also implement the `pipeline: legacy` warning via the existing removed-option
  mechanism (`repo-config.ts:139-151`), and note `salvage()` (`:217-223`) keeps a valid `pipeline` key, so the
  warning must be emitted on the salvaged path too.
- **L7. Gap rendering can blow the summary budget (§3.3).** Coverage warnings are one unbounded joined line inside
  the fixed part of the summary (`render.ts:360,441-442`); 40 failed units with reasons could crowd out the finding
  lists or exceed platform limits. Cap like `skippedFiles` (first N + count, `render.ts:402`), rest to the check run.
- **L8. Loose ends in the design text.** `planCoverage(plan, reads)` has no OCR input though §3.5 needs it;
  `readersOf` and per-stage dispatch duplicate the expected-set logic — stages should dispatch *from* `readersOf`
  so they can't drift; `interfaces.text` (≤60k) is stored in the WorkDoc JSON rewritten on every `saveWork`, the
  exact cost §6.10 cites for not storing unit text (fine, but acknowledge it); the `tooLarge` message should say
  `exclude` must land on the base branch first (config never comes from the PR, `pipeline.ts:129-140`), else users
  edit the PR and wait in vain; state that hunter `areaId` remains the *area* index so `HUNT_CAP_PER_AREA`
  (`funnel.ts:168,242-249`) doesn't silently multiply by parts — and note today's `huntAreas` telemetry actually
  counts parts, not areas (`hunt.ts:213`), which step 6 fixes incidentally.

## Simpler-design summary
Beyond M6/M7: most of the round's value (one partition, content keys, one coverage check, ceiling) survives if you
(a) merge subsets for checks/design (H5), (b) drop old-checkpoint compat (M7), (c) drop L2 chunking (M8),
(d) retire legacy first (M9). One further simplification to consider: units already are areas-or-parts; carrying
both `areas` and `units` plus per-unit `ranges` in the checkpoint (§3.1) duplicates what `unitDiff` recomputes —
`ranges` in particular is only needed transiently for hit homing and could be recomputed with the text, shrinking
`PlanUnit` to paths + part/of + chars and one less stored structure to keep in sync.

## Checked and sound
- **§1 current state.** Verified line-by-line: `planAreas` cap mechanics (`areas.ts:123-227,135-138,202-205`),
  quadratic `files.find` (`:183`), prepare/graph gating (`pipeline.ts:141-162,147-150`), hunter 180k re-split and
  pool (`hunt.ts:152,199-218`), design's >1-area rule, 150k split, position keys and queue
  (`task.ts:275,287,340-397`), checks' 120k/70k budgets, hit homing, sequential jobs, content `jobKey`, name-keyed
  memo, hitless-part jobs (`checks.ts:86-100,139,231,244-316`), OCR's single whole-delta run and the three fields
  read today (`funnel.ts:42-79`, `ocr-review.ts:140-215`), legacy split points (200k/400k, `pipeline.ts:268,312`),
  coverage assembly points (`render.ts:348-360,427`), `ranOrigins`/`aiCovered` loci, `notInPrompt` being dead
  (hunter always sets `omitted: []`, `hunt.ts:214`), admission caps (`admission.ts:82`), OCR outside admission.
  One 3-line miss (L1).
- **§2 measurements.** Reproduced exactly with the repo's own code at `006951f`: 92 files, 17,527 logic lines,
  800,459 diff chars, 54 files with edges, 264 edges, concerns 75f/15,987l + 4 small, today's 8 areas at
  84,921/100,057/130,778 chars (≈ the table's 85k/100k/131k), no-cap 13 areas 51k/61k/80k. (The
  interface-map count is the exception — M5.)
- **OCR shape claims.** The installed 1.13.13 binary's JSON tags include `manifest`, `coverage`, `selected`,
  `completed`, `reused`, `failed`, `excluded`, `exclude_reason`, `terminal_state`; reason strings `too_large`,
  `unsupported_ext`, `secret_exclude` are present; `ocr review --help` confirms no include/file-list flag
  (`--exclude`, `--preview` only), supporting the keep-one-run decision and its resume/grouping rationale. The
  plan's caution that the shape is unverified from a live run remains appropriate.
- **Decision 6 (rule checks read only hit units)** matches `docs/checks.md:13,20` as claimed.
- **Legacy retirement consumer analysis.** Searching `src/`+`eval/` confirms `ocrPlan`/`batchGroups`/`leadTurn`/
  `reviewerInstructions` are used only by `aiReview`, its `review.ts` branch, and `eval/run.ts`/`eval/compare.ts`;
  the plan correctly keeps `reviewerInput` (checks, `checks.ts:288`) and the `main` role (deep checks,
  `checks.ts:286`) and correctly notes `LeadDoc` has no deployed data (no deployment yet, HANDOFF item 3).
- **Deletions/renames/binary under units** inherit today's correct handling: `prDiff -M` with literal pathspecs
  (`workspace.ts:183-204`), deletion hunks visible to the hunter, numstat `-z` rename parsing (`areas.ts:56-76`),
  zero-weight paths still planned (`areas.ts:130-133`). Moving design onto `unitDiff` also incidentally hardens
  it: its hand-rolled diff lacks `--no-ext-diff/--no-textconv` and fixed prefixes (`task.ts:349-357`).
- **Cost double-counting protections the plan relies on exist**: `runSubagent` returns memoized results without
  admission or re-report (`subagent.ts:91-97`), `reportedTurn` marks each design request reported once
  (`subagent.ts:281-316`), OCR memoizes non-failed non-quota results and resumes sessions
  (`funnel.ts:48-78`, `ocr-review.ts:96-138`), `runtime.memo` is task-scoped as §3.7 assumes (subagent key contract,
  `subagent.ts:29`). The verifier's two-attempt token accounting counts each attempt once (`verify.ts:291-299`).
- **Char-based packing (decision 1)** and dropping the 0.2 deletion weight for sizing are right for prompt
  budgets; keeping lines only for nudges/display is consistent with `areas.ts`'s dual use today.
- **`eval/funnel.ts` fallback** is real: it calls `hunt` without areas (`eval/funnel.ts:260`), so §4's no-units
  fallback (via its existing `diffFor`) is needed and sufficient.
