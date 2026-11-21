# Review of `plans/r4-review-plan.md` (one review plan per PR)

Reviewer: Fable. Read-only: no code edited, nothing committed, no Bumblebee run, no model calls. Line numbers are
for `7535f86` (`src/` is unchanged since the plan's `006951f`).

**Counts: 2 high · 8 medium · 6 low.**

How I checked:
- Read the plan and its brief, then every file the plan cites: `areas.ts`, `diff-budget.ts`, `pipeline.ts`,
  `funnel.ts`, `ocr-review.ts`, `ocr.ts`, `checks.ts`, `hunt.ts`, `verify.ts`, `consolidate.ts`, `subagent.ts`,
  `admission.ts`, `design/task.ts`, `review.ts`, `aggregate.ts`, `render.ts`, `models/index.ts`, `repo-config.ts`,
  `atlas/context.ts`, `atlas/structure.ts`, `eval/*.ts`, the docs.
- Three no-model probes:
  1. A scratch git repo: a 300-line file renamed with one line added, diffed the way `prDiff` does.
  2. `ocr review --preview --format json` (OCR 1.13.13, no LLM) on that scratch repo.
  3. The `run_manifest` records in the OCR session logs already on this machine (`~/.opencodereview/sessions`, written
     by OCR 1.13.6): 5 manifests, keys only.
- Not verified: the plan's §2 measurements (I did not rerun the script), and the OCR source paths in §3.5.

---

## High

### H1. The ceiling of 40 units is sized on stage 1 only; the verifier and the consolidator grow with the PR and are left "unchanged"
- **Plan:** §0 (Ceiling), §2 (cost, latency and the scaling table), §3.2 last row, §4 "Verifier, consolidator, gate,
  ledger: unchanged".
- **Code:** `src/agents/verify.ts:173-174,232,279` (chunks of 8 claims, 2 at a time, tier `verify` = Opus);
  `src/models/index.ts:67-69` (verifier, hunter and consolidator all use the `claude-code` chain);
  `src/models/admission.ts:82` (`claude-code` cap 2); `src/agents/consolidate.ts:205-222` (every finding in **one**
  prompt, `maxTurns: 8`).
- **Problem.**
  - The scaling table counts "Stage-1 Opus" (units + 1) and stops. The verifier runs on the same 2 Opus slots, and its
    work grows with the diff too. Run 2 of the self-review (8 areas) had 311 claims, so about 39 verifier chunks next
    to 8 hunter conversations, and took 74 min and about $27 in total (`run2-review.md:298,843`).
  - Scaled linearly to 40 units (an estimate): about 1,550 claims, about 195 verifier chunks plus 41 hunter
    conversations, so about 236 Opus conversations on 2 slots. That is roughly 6 hours and $130 list price, not the
    "~3 h" the table gives. A Claude Code subscription will hit its usage limit on the way, and each limit is a
    durable sleep (`review.ts:275-281`).
  - The consolidator gets every non-blocking finding in a single prompt. Each row is up to about 1.2k characters
    (`consolidate.ts:109-111`). Run 2 had 572 open findings at 8 areas. At 40 units that is thousands of rows and
    megabytes in one prompt, so the consolidator fails and the review falls back to "findings placed by severity" with
    a warning (`render.ts:361-362`). The plan's own rule (every prompt fits) is broken by a stage it calls unchanged.
- **Change to the plan.**
  1. Add the verifier and the consolidator to §2's cost model and table: total Opus conversations ≈ units + 1 +
     claims / 8, with claims per unit taken from run 2 (about 39 per unit).
  2. Give the consolidator a budget: consolidate per area first (merge and rank inside an area), then one final pass
     over each area's inline candidates; or split its input with the same size rule and merge the placements. Either
     way, state the largest consolidator prompt at the ceiling.
  3. Re-decide `BB_MAX_UNITS` from the full number, and put the full number in the size nudge ("about N Opus
     conversations").
  4. Add a verify step: build the consolidator input for a synthetic 40-unit finding set and print its size.

### H2. A failed or short file inventory gives an empty plan, and an empty plan reads as "everything was reviewed"
- **Plan:** §3.1 step 1 ("`fileWeights` … reused, unchanged"), §3.3 (`planCoverage`: expected units minus done), V1.
- **Code:** `src/review/pipeline.ts:142` (`fileWeights(...).catch(() => [])`), `:158-159` (only weights whose path is
  in `deltaSet` reach the planner), `src/review/areas.ts:129-133`.
- **Problem.**
  - Today, when `git diff --numstat` fails or a delta path is missing from it, only the hunter is affected: design
    reads `p.deltaPaths` (`design/task.ts:291`) and the checks read `deltaPaths` (`checks.ts:141-142`).
  - In the new design every stage reads the plan, and coverage is "expected units minus units read". With no units,
    nothing is expected, so there are no gaps: the summary says every reviewable changed line was read, and
    `aiCovered` is true (every unit of an empty set was read), so `lastReviewedSha` advances.
  - V1 checks "every reviewable delta path is in exactly one area" only on the snapshot repo, in a throwaway script.
    Nothing checks it at run time.
- **Change to the plan.**
  1. `buildPlan` takes its file universe from `deltaPaths` (the `--name-status -z` inventory), not from the weights. A
     path without a weight gets a default size and is still planned.
  2. A `fileWeights` or `prDiff` failure in `buildPlan` throws (the `prepare` phase then fails closed, as any other
     prepare error does); it is never caught into an empty list.
  3. A run-time invariant at the end of `buildPlan`, kept in the code: the union of `unit.paths` (code and aux) plus
     `skipped` equals `deltaPaths`. A missing path becomes a `CoverageGap` with stage `plan`, so it is named in "Not
     fully reviewed" and `aiCovered` is false.

---

## Medium

### M1. The cross-area pass is one conversation whatever the PR's size, and its map is mostly noise; a per-unit slice of the same map would catch more for less
- **Plan:** §0 (Cross-area pass), §2 ("199 of 264 import edges cross areas", "402 cross-area symbol uses"), §3.4.
- **Code:** `src/agents/hunt.ts:96-98,236` (each hunter is already told to grep callers across the area boundary),
  `:282` (findings on paths outside `changed` are dropped), `src/review/pipeline.ts:151-157` (edges are kept only when
  both ends are in the delta), `src/atlas/structure.ts:14,18` (the graph stores file-to-file edges only, no names).
- **Problem.**
  - On this repo 75% of import edges cross areas, because one 75-file concern is cut by size. So the map lists most
    of the PR's imports, not the risky ones. One conversation with `maxTurns 40` cannot read both sides of 402 uses;
    at 40 units the map is cut at 60k and the pass sees a small part of it. Its yield falls exactly where the PR gets
    bigger.
  - The useful order (names that appear on a changed line of the exporter) does nothing on a PR of new files, where
    every line is changed.
  - Incremental reviews are specified twice, differently: "runs with 2 or more code areas" and "only edges where one
    side is in the delta". A small delta is one area, so the pass never runs, although delta-to-rest-of-PR edges are
    the ones that matter then. The edges the plan would need are filtered out in `prepare`, and a finding on the
    non-delta side would be dropped by `hunt.ts:282`.
  - Name extraction is new parsing code for three languages, for a map that is context only.
- **Change to the plan.**
  1. Give each unit's hunter its own slice of the interface map in its prompt (a few thousand characters): the names
     this unit exports that other areas use, with the use sites as `file:line`; and the names it imports from other
     areas, marked when the exporter's declaration is on a changed line. This costs no extra conversation, scales
     with the PR, and turns the existing "check the boundary" instruction into a list of places to read.
  2. Keep a separate cross-area pass only for edges where both sides changed in this PR and the imported name is on a
     changed line of an existing (not new) file. Chunk it by the same size rule when that list is over budget, and
     skip it when the list is empty.
  3. Pick one rule for incremental reviews and write it down. Suggested: the slices use edges between the delta and
     all PR files; no separate pass on an incremental review.
  4. Report "interfaces listed" per unit in telemetry only if a slice was cut.

### M2. A renamed file is read as a wholly new file, and is counted at full size against the nudge and the ceiling
- **Plan:** §3.1 steps 1 and 4, §6.1 (size by characters), §7 (only deletions are discussed), V2 ("rename into a path
  with a space" checks parsing only).
- **Code:** `src/git/workspace.ts:183-204` (`-M` with `:(literal)` pathspecs), `src/review/pipeline.ts:36-40`
  (a rename contributes only its new path), `src/review/areas.ts:56-75` (`numstat -M` sees the rename: weight 0 → 1).
- **Verified.** A 300-line file renamed with 1 line added: the whole-range diff is 340 characters (a rename section);
  the same diff limited to the new path, which is what `prDiff(…, paths)` produces, is 12,023 characters (a new file
  of 301 added lines). Adding the old path to the pathspec gives 340 again.
- **Problem.**
  - Git pairs renames after applying the pathspec, so every path-limited diff shows a rename as an addition. This
    happens today in the hunter and design, but area sizes come from `numstat`, which sees the rename. The plan moves
    sizing to the characters of the path-limited diff, so the two now agree on the wrong number.
  - Moving a directory is a common refactor. A moved 30k-line package becomes about 14 units of code the PR did not
    change: 14 Opus conversations, findings on pre-existing code presented as new, the size nudge, and for a large
    tree the refusal ("Not AI-reviewed") of a PR that is almost all `git mv`.
  - Pairing can also differ between the whole-delta diff (step 1, sizes) and an area's diff (step 4, units) when a
    deleted file and an added file are similar: paired in one, separate in the other.
  - OCR does see the rename (`--preview` reports `"status": "renamed", "insertions": 1` for the probe), so OCR and the
    hunter disagree about what changed in the same file.
- **Change to the plan.**
  1. `fileWeights` already parses the old path (`areas.ts:57,66-69`); keep it (`renamedFrom`). Every diff the plan
     makes (`buildPlan`'s sizing diff and `unitDiff`) passes the old path next to the new one, so a rename is a rename
     section in its unit. `sections()` already keys such a section by the new path (`diff-budget.ts:35,39-40`).
  2. If that is not taken, pass `--no-renames` to every plan diff, so sizing and units at least agree, and say in §7
     that moved code is read as new.
  3. V2 gets a real case: a moved file with a small edit, checked for unit size and for one unit path.

### M3. LLM checks are cut by unit, so a narrow check is fragmented into many small jobs and loses its cross-file view
- **Plan:** §0 (LLM checks), §3.2 rows 4–5, §2 ("1 job per matching LLM check" per unit), V7.
- **Code:** `src/review/checks.ts:244-263` (today the check's own filtered diff is split: 9 small matching files are
  one job).
- **Problem.**
  - A unit is at most 100k of everything; a check's diff is only the sections of the files matching its `paths`,
    usually a small part of each unit. One job per matching unit means a check on `**/migrations/*.sql` with one file
    in each of 9 units runs 9 conversations of a few kilobytes, where today it runs 1. At the ceiling that is up to 40
    jobs for a check that fits one prompt.
  - A check that relates files to each other ("every new route has a permission entry") no longer sees them
    together.
  - Jobs are checks × units, at 2 in parallel. Five broad checks on 40 units is 200 Sol conversations: that queue,
    not the hunter, becomes the critical path. §2 does not count it.
- **Change to the plan.** Units stay the atoms of coverage, but a stage may read several in one conversation. For each
  check, pack consecutive matching units' filtered sections into jobs up to the budget (minus the real hit list). A
  finished job marks all its units read; a failed job marks all of them as gaps. The same packing applies to design
  when a unit has little source. Add the check-job count to the §2 table and to V7 (9 units with one small matching
  file each → 1 job).

### M4. Aux units are outside the ceiling, so a catch-all check on a lockfile or generated file is still unbounded
- **Plan:** §3.1 steps 5–6 ("`tooLarge` when **code** units > `BB_MAX_UNITS`"), §6.7.
- **Code:** `src/durable/tasks/review.ts:428` (checks see every non-excluded delta path, lockfiles included),
  `src/review/areas.ts:27-39`.
- **Problem.** A check with `paths: ["**/*"]` matches a 3 MB `pnpm-lock.yaml` or a generated `openapi.json`. Those
  become 30 aux units, read by every catch-all LLM check, and none of them counts toward the ceiling or the nudge.
  This is the M3 trigger from round 3 (`r3-product-review2.md:108-114`), kept under a new name.
- **Change to the plan.** Count aux units in `tooLarge` and the nudge; or build aux units only for checks whose
  `paths` match no code file in this PR (a check written for lockfiles), and for other checks list the skipped files
  as "not read by this check: generated/lock" in the check's telemetry line. State which.

### M5. The OCR coverage mapping is written from OCR's source; real manifests on this machine and `--preview` say something different
- **Plan:** §3.5 ("Report", "The guarantee and the report"), §7 (OCR manifest shape), V4 (fixture "written from the
  OCR structs").
- **Code:** `src/review/ocr-review.ts:192-215` (what is parsed today), `src/review/ocr.ts:42-46` (the legacy
  `delegate preview` call the plan deletes).
- **Evidence.**
  - Five `run_manifest` records in local OCR session logs (1.13.6): `coverage` has `selected`, `completed`, `reused`,
    `failed` and **`waived`**; entries are `{item_id, path, fingerprint}`, and failed ones add `classification` and
    `reason` (seen: `provider`). None has an `excluded` list. The plan's parser expects `excluded` with
    `exclude_reason` there, and does not mention `waived`.
  - `ocr review --from … --to … --preview --format json` (1.13.13) returns in about 2 seconds without an LLM: one row
    per changed file with `status`, `will_review` and `exclude_reason` (seen: `unsupported_ext`, `binary`).
- **Problem.**
  - If excluded files are not in the review manifest, "files OCR excluded as `too_large`" can't be found there, and
    "selected files never completed" is the only gap the plan can see.
  - The plan lists three exclusion reasons as OCR's scope and three kinds of gap. Any other reason
    (`user_exclude`, `secret_exclude`, an unknown one) is unspecified, so it is silently neither.
  - One more observation, cause unknown: my first preview probe included a 3 MB single-line JSON file and had not
    returned after 120 seconds; I stopped it. Without that file it took 2 seconds.
- **Change to the plan.**
  1. In `ocrStage`, run `--preview` first (memoized with the OCR key). It gives the expected set (`will_review`) and
     every exclusion with its reason, before any model call.
  2. Take completion from the manifest (`completed`, `reused`, `failed`); decide and state what `waived` means for
     coverage.
  3. Treat exclusion reasons as an allow-list: `unsupported_ext`, `binary`, `deleted` and the repo's own `exclude` are
     scope; every other reason is a gap unless the hunter read the file.
  4. Build the V4 fixture from the real manifests in the session logs, and confirm where the CLI's JSON output puts
     the manifest before writing the parser (the session log has it as `session_end.run_manifest`).
  5. Give the preview call its own short timeout and report "OCR preview failed" as a gap for the whole stage.

### M6. A big review sits in front of every other PR on the two Opus slots for hours; pools larger than the provider cap make it worse
- **Plan:** §3.6 ("Pools decide queue order and memory, not provider load"), §6.13, §7.
- **Code:** `src/models/admission.ts:182-216` (FIFO waiters per provider), `:82`; `src/agents/hunt.ts:148-151`;
  `src/durable/tasks/review.ts:273-281` (a rate-limited review sleeps and keeps its review slot);
  `src/config/env.ts:19` (`BB_MAX_REVIEWS` 4); replies also use Opus (`models/index.ts:73`).
- **Problem.**
  - Queue order is the fairness question. With `BB_HUNT_PARALLEL` 4 and a cap of 2, the big review always has 2
    conversations running and 2 waiting. A small PR's hunter, verifier chunk or `@bumblebee` reply joins behind those
    2 waiters, each a 6–10 minute conversation, for the whole 3–6 hours (H1).
  - On the Sol account: design 3 + check jobs 2 is 5 against a cap of 4, plus OCR's 4 outside admission.
  - The review holds one of 4 review slots through every usage-limit sleep.
- **Change to the plan.** For a plan above the nudge threshold, cap each pool at the provider cap minus one (hunter
  pool 1 on `claude-code`), so another PR's call gets the next free slot; say so in §3.6 with the latency it costs.
  Or add a per-task limit inside admission. Also state the expected time a review slot is held at 40 units.

### M7. The new `aiCovered` and "possibly fixed" rules are true on empty sets and undefined when AI is off
- **Plan:** §3.3 (`aiCovered`, "possibly fixed"), §3.6 ("no AI stage runs").
- **Code:** `src/durable/tasks/review.ts:740,755-762` (today `aiCovered` is true when AI is off: `w.ai` is null);
  `src/review/aggregate.ts:186-192`; `review.ts:451-469` (the verifier and consolidator run whenever `aiOn`).
- **Problem.**
  - "True only when every code unit was read by the hunter or OCR": with `ai: false`, a bot author or `--no-ai`, no
    unit is read, so `aiCovered` becomes false and `lastReviewedSha` never advances for those PRs. Read the other way
    (no units expected), it is true for an empty plan (H2).
  - "`ai:hunt` holds for a path when every unit holding it was read": a ledger entry on a path that is now excluded
    or skipped is in no unit, so the rule is true and the finding turns "possibly fixed" although nobody read it.
  - With `tooLarge`, §0 says no AI stage runs, but §3.6 skips only the four stage-1 readers. The verifier and
    consolidator would still run on scanner and deterministic-check claims.
- **Change to the plan.** Write the three cases into §3.3: AI off → `aiCovered` as today (true) and no AI origin is
  reread; a path in no unit is never reread; `tooLarge` → say whether the verifier and consolidator run on
  non-AI claims (suggested: yes, they are small) and set `ai.status` to `skipped` with the reason. Add the three to V4.

### M8. One failed unit now makes the next push review the whole range again, and a failed unit is never retried inside the task
- **Plan:** §3.3 (`aiCovered` stricter than today), §3.7 (`runtime.memo` is task-scoped).
- **Code:** `src/durable/tasks/review.ts:140-151` (a stage whose status is `partial` is stored and never rerun),
  `src/agents/subagent.ts:61,103-255` (4 attempts, then `failed`), `src/review/pipeline.ts:107-127`.
- **Problem.** The stricter rule is right, but its cost is not in the plan. On a 30-unit PR, one unit that fails in
  both the hunter and OCR keeps `lastReviewedSha` back, so the next push reviews the old range plus the new commits:
  all 30 units again, at full price, because memos don't cross tasks. The more units a PR has, the more likely one
  fails, so big PRs are the ones that loop.
- **Change to the plan.** After the hunter pool finishes, retry each failed unit once (a new round, as
  `subagent.ts:84-90` already supports) before reporting a gap. State the cost of a held-back `lastReviewedSha` in §7.

---

## Low

### L1. The plan handles old checkpoints but also says nothing is deployed
- **Plan:** §3.1 "Old checkpoints", §7 "Plan drift on upgrade mid-task", V8, checklist step 5; against §3.8 ("`LeadDoc`
  has no deployed data (no server is deployed yet)").
- **Problem.** If no server runs, no task can resume from an old checkpoint. If the fallback is kept anyway, it is
  incomplete: the rebuilt plan is not saved, but `publish` needs it (`review.ts:695-699`), and a `hunt` stage memo
  from the old code has no `reads`, so every unit would be reported unread.
- **Change.** Drop the fallback, V8 and the drift paragraph; or save the rebuilt plan into `Work` and treat a stage
  result without `reads` as "rerun the stage".

### L2. Legacy leftovers the plan and V9 miss
- **Plan:** §3.8, V9, checklist steps 12–13.
- **Code and docs:**
  - `docs/setup.md:131` and `src/atlas/README.md:16` tell the reader to run `eval/run.ts`.
  - `PrStateDoc.leadConversationId` (`src/durable/docs.ts:63,92`, reset at `src/durable/router.ts:103`).
  - `atlasContext` (`src/atlas/context.ts:54`) is called only by `aiReview` (`pipeline.ts:255-260`); it and the
    history and blast-radius helpers become dead code.
  - The ledger read in the `ai` phase (`review.ts:420`) is only for the legacy path.
  - `eval/RESULTS.md:44` records the decision to keep the lead as opt-in; the HANDOFF should say it is reversed.
- **Change.** Add these to §3.8 and step 12/13, decide whether atlas context is deleted or given to the hunter, and
  add `leadConversationId|atlasContext|eval/(run|compare)` to V9's pattern.

### L3. Cross-area findings share the origin `ai:hunt`, so unit hunters mark them "possibly fixed"
- **Plan:** §3.3 ("`ai:hunt` holds for a path when every unit holding it was read by the hunter"), §3.4.
- **Code:** `src/review/aggregate.ts:186-192`.
- **Problem.** A cross-area finding from a full review is in the ledger as `ai:hunt`. On the next (incremental,
  one-area) push the cross pass does not run, the unit's hunter reads the path and does not repeat the finding, and
  it turns "possibly fixed".
- **Change.** Give cross-area findings their own origin (`ai:cross`), reread only when the cross pass ran; or, with
  M1's per-unit slices, there is no separate origin to track.

### L4. The too-large message does not say what makes the PR too large
- **Plan:** §3.6 (the `tooLarge` text).
- **Problem.** "Split it, or add vendored or generated paths to `exclude`" leaves the author to find the paths. The
  usual cause is one directory or a few data files, and whole deleted directories count at full size too (§7).
- **Change.** `tooLarge` lists the top 5 directories or files by diff size with their share ("`fixtures/` 2.1 MB,
  61%"), and says when most of the size is deletions.

### L5. `unitDiff` must use the stored plan's inputs, and oversized files leave small remainder units
- **Plan:** §3.1 ("same shas, same paths, same budget, so the same text"), step 4.
- **Problem.** The budget comes from `BB_PLAN_CHARS`; a restart with a different value recomputes different units
  against stored indexes. And a 250k file becomes 3 units of 100k, 100k and 50k; the last is not packed with its
  neighbours.
- **Change.** `unitDiff` reads `plan.budget` and `plan.version`, never the environment. Either accept remainder units
  and say so, or let the last part of a multi-part area take other files of the same concern.

### L6. Check the OCR timeout formula against the one measured run
- **Plan:** §3.5 (`max(25, 3 × units)` minutes), §2 (OCR on the big4 PR took 1,568 s).
- **Problem.** 1,568 s is 26 minutes, already over the 25-minute floor that every plan of up to 8 units gets. A
  timeout turns into a partial OCR run and per-file gaps.
- **Change.** State big4's unit count next to the formula and pick the factor from it; V4 gets a "timeout" manifest.

---

## Simpler shape that meets the same goals

- **Units are atoms; stages may read several at once** (M3). This keeps one partition and one coverage check, and
  removes the checks × units blow-up.
- **Per-unit interface slices instead of a blind extra pass** (M1). No new stage, no new origin (L3), no new key.
- **`ocr review --preview` for the expected set** (M5). It replaces reading OCR's source for the exclusion list.
- **No old-checkpoint path** (L1).

Checklist changes: add the run-time plan invariant to step 3 (H2); add the consolidator budget and the full cost table
before step 6 (H1); step 2 removes line packing before `plan.ts` exists, so say what `prepare` passes to `planAreas`
between steps 2 and 5; step 9 starts with the `--preview` call and a real manifest (M5).

---

## Checked and sound

- **File and line claims.** Every citation in §1, §3.8, §4 and §5 matches the code, with one slip: the hunter's key is
  at `hunt.ts:253`, not `:256`.
- **`notInPrompt` is dead.** `hunt.ts:214` sets `omitted = []` and nothing adds to it.
- **Content keys.** `runSubagent` derives its conversation, request, failed-round and result memos from `spec.key`
  (`subagent.ts:84-100,129-131,159`), so a key built from the unit text is safe on rerun: a finished unit returns its
  stored result without a new admission pick or a second charge. `runtime.memo` is per task and write-once
  (`pi-durable` `types.d.ts:256-259`), so a new push never reuses another range's answer.
- **Rerun after `RetryLater`.** The four stage-1 branches settle before the phase sleeps (`settleAll`, `pool`), and
  each finished stage is stored (`review.ts:140-151`), so nothing is paid twice.
- **Check job keys.** `jobKey` hashes the diff and the hit keys (`checks.ts:86-94`); ast-grep output is sorted
  (`:76-82`), so the proposed check memo key is stable.
- **OCR has no include list.** `ocr review --help` (1.13.13) offers only `--exclude`; one run over the PR with its
  own grouping is the right call, and the reasons in §3.5 hold (`resumableSession` matches on from/to/model,
  `ocr-review.ts:127-134`).
- **Size by characters, 100k.** 800,459 characters over 17,527 logic lines is about 46 characters a line, so 100k is
  about 2.2k lines, as the brief says. A 100k unit plus a 50k hit list (200 hits × about 250 characters) fits.
- **Rule-backed checks reading only units with hits** matches `docs/checks.md:13,20`.
- **`splitDiff` as the unit cutter.** It loses nothing at file, hunk and line level and repeats headers
  (`diff-budget.ts:116-214`); binary, mode-only and deleted sections keep a path (`:33-41`).
- **Retiring legacy.** Nothing in `src/` outside the listed parts depends on it; `eval/funnel.ts:260` calls `hunt`
  without areas, so the one-unit fallback is needed, as planned. `pipeline` and `lead` still parsing avoids a config
  error (`repo-config.ts:26-28`).
- **`aiCovered` and per-path "possibly fixed"** are the right direction (today a partial hunter whose missed files
  OCR also missed still advances, `review.ts:740`); M7 and M8 are about the edges and the cost.
