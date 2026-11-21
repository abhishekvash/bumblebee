# Review 2: round-3 product, second batch (`07cc838..abhishekvash/r3-product`)

Reviewer: Opus, read-only. Scope: the 14 commits d8c92e0 … 21ae904, which cover:
- the fixes for the first product review (M1–M3, L1–L3);
- the per-section check-run budget;
- input coverage: `splitDiff` for the hunter, design, LLM focused checks (and ast-grep match batches) and the legacy
  aiReview, plus the "Not fully reviewed" coverage line.

Line numbers are for the branch (`21ae904`).

How I checked:
- I read every hunk and the code around it: `runSubagent`'s durable keys, design's memo and request-id rounds,
  `funnelOutcome`, `applyFunnel`'s per-area cap, aggregate's fixed / possibly-fixed logic, the ledger update in
  `review.ts`, `renderCheck`/`cap`, and `planAreas`.
- I used a detached scratch worktree (`~/bbscratch/review2`). `npx tsc --noEmit` is clean apart from the missing,
  gitignored `vendor/pi-claude-code/dist`. `npx biome check src` exits 0.
- Throwaway scripts ran `splitDiff` on a real 2.5 MB `git diff -M`:
  - a file with ~6,700 hunks;
  - a 30,000-line single hunk;
  - a deletion and a rename into a path with a space;
  - a binary file, a mode change and a "\ No newline" marker;
  - C-quoted paths (a tab, UTF-8);
  - a 300k-character single line;
  - a new 3,000-line file.

  Each ran at budgets of 180k, 70k, 50k and 20k, and a checker compared every file's body lines, in order, against
  the original.
- Other scripts:
  - ran `fitSuggestion` on 3 indentation cases;
  - ran `ast-grep scan` three times over the same 200 files to see whether its output order is stable.
- No model calls and no Bumblebee runs.

Counts: **0 high · 3 medium · 7 low.**

---

## Medium

### M1. LLM focused-check batches are keyed by index, but ast-grep's match order changes on every run, so a phase rerun can skip matches without saying so
`src/review/checks.ts:227-260` (jobs built from `hits`, key `check-${name}-p${j}`), with `astGrep` returning matches
unsorted at `src/review/checks.ts:72-75`.

- **Problem.**
  - Each job's durable key is its position `j`.
  - `runSubagent` returns the memoized result for a key that already finished (`sub:${key}:result`) without looking
    at the input.
  - Batch membership depends on the order of `hits`, and ast-grep scans files in parallel. Three runs of
    `ast-grep scan --json=compact` over the same 200 files gave three different file orders (three different
    hashes).
  - So when a check's matches in one part are more than one batch (over 200) and the check phase reruns, the
    completed indices return their old batches and the remaining indices take new ones. Reruns are expected: after
    `RetryLater` on a provider cooldown over 120 s, or after a crash.
  - Some matches are then examined twice and others never. The check then completes, so it is memoized and listed
    as ran. The coverage line says "every reviewable changed line was read".
- **Trigger.**
  1. An `llm: true` check with an ast-grep rule matches 600 times in files that land in one part (3 jobs).
  2. Jobs 0 and 1 finish. Job 2 hits an Opus rate-limit cooldown, so `RetryLater` is thrown and the phase sleeps and
     reruns.
  3. ast-grep runs again in a different order. Jobs 0 and 1 replay the old batches, and job 2 examines the new third
     batch.
  4. About a third of the matches are never shown to any model, and nothing reports it.
- **Fix.** Either of these:
  - sort `hits` deterministically in `astGrep` (file, start line, start column, rule id);
  - or put a short hash of the job's content (part text and hit keys) in the key, like `check-${name}-p${j}-${hash}`.

  Sorting is one line and also keeps part assignment and prompts stable.

### M2. A hunk split at lines repeats the hunk's first header, so models anchor later lines at the hunk's start
`src/review/diff-budget.ts:118-129` (`pieces`, the "continued" header at line 125).

- **Problem.**
  - Each continuation part starts with `${at} (continued: the same hunk, later lines)`, where `at` is the original
    `@@ -a,b +c,d @@`.
  - The prompts ask for NEW-file line numbers (hunter `hunt.ts:112`; checks and design the same). A model that
    counts from the nearest hunk header puts every finding in a continuation part near line `c`.
  - Only the hunter's evidence quote is checked against what it read, not the finding's `startLine`. Checks and
    design findings have no check at all.
  - A mis-anchored finding is posted inline on the wrong line, or fails to anchor and is moved to the summary.
- **Trigger.** It doesn't need a pathological diff: any new file is one hunk.
  - A new 3,000-line module split at the check budget used when there are matches (70k) gives three parts. All three
    say `@@ -0,0 +1,3000 @@`.
  - The second part actually starts at new line 1124, the third at about 2212 (verified).
  - The hunter (180k) and design (150k) need a new file of about 4,000 lines or more.
- **Fix.**
  - While splitting, count the old/new lines consumed (` ` both sides, `-` old side, `+` new side; skip `\`).
  - Give each continuation a valid header: `@@ -${a+oldSeen},${restOld} +${c+newSeen},${restNew} @@ (continued)`.
  - Optionally give `DiffPart` the new-side line ranges per path. Checks could then put each ast-grep match in the
    part whose range holds the match, instead of "the first part with the file". Today a match at line 2500 of the
    new module is sent with part 1's diff, which doesn't contain it.

### M3. No ceiling on parts: cost and latency now grow with diff size, which `planAreas`' cap of 8 used to bound
- `src/agents/hunt.ts:199-210`, `src/checks/design/task.ts:347-368` and `src/review/checks.ts:245-305` (jobs run one
  after another).
- `src/review/pipeline.ts:311-353` (main parts all started at once).
- The intended ceiling: `src/review/areas.ts:10,128` ("the per-area budget grows instead of the count").

- **Problem.**
  - `planAreas` deliberately caps areas at 8 and grows each area instead. With `fitDiff`, 8 was the ceiling on
    hunter and design conversations.
  - `splitDiff` removes that ceiling. Every 180k characters of an area's diff is another Opus-high hunter
    conversation (30 turns), and every 150k another Sol design conversation.
  - Every 120k (70k when there are matches) is another conversation per LLM focused check, and those run
    **sequentially**, check after check and job after job.
  - The 50k match-list reserve is taken whenever there is even one match, so a check with 3 matches gets parts
    almost half the size it could have.
  - The only limit left is the daily API budget, and only on API-key routes. One PR can spend it for every other
    PR that day.
- **Trigger.**
  - A PR changes a 2 MB data or fixture file that `isSkippable` doesn't match: `fixtures/*.json`, `db/seed.sql`,
    `locales/*.json`, a big test snapshot not under `__snapshots__`.
  - The hunter: about 12 Opus conversations for that area alone, where there used to be 1.
  - A focused check on `**/*`: about 17 to 29 sequential conversations, which makes it the slowest branch of stage 1.
  - The handoff notes that at this repo's size a focused check covering every file already needs 7 sequential
    parts.
- **Fix.** Keep the principle (read everything), but make the cost explicit and bounded:
  1. Run a check's jobs with a small pool, as the hunter does (admission slots still cap concurrency). Size the
     match reserve from the actual match list instead of a fixed 50k.
  2. Add a per-review ceiling on extra parts, for example `BB_MAX_PARTS`. Past it, the remaining parts are not
     run, and they are named in the Coverage line ("N parts of `fixtures/big.json` not read: part ceiling"). That
     way a size limit is never silent, which is what the user principle asks for.
  3. Alternatively, or as well, treat large data files (json/csv/sql/yaml over N lines) the way generated files are
     treated: skipped on purpose and listed. Then a deliberate policy decides it, not the part count.

---

## Low

### L1. `pathOf` keeps Git's trailing TAB on paths with a space, so part paths don't match the PR's paths
`src/review/diff-budget.ts:34-37`.

- **Problem.** For a path containing a space, Git writes `+++ b/d/ren dst.txt\t` (a tab after the name). `pathOf`
  returns `d/ren dst.txt\t` (verified). The effects:
  - the hunter prompt's "Changed files in your area" lists the wrong name (`hunt.ts:234`);
  - design's and aiReview's `own` filters drop the file, so they fall back to the whole area or batch;
  - checks can't find the file in any part, so all its matches go to part 0, whose diff may not contain that file.

  Nothing is lost, because the diff text itself is intact.
- **Fix.** Strip one trailing `\t` from the `+++`/`---` capture (`.replace(/\t$/, "")`) before unquoting.

### L2. A line longer than a part produces an over-budget part (and an empty-hunk part before it)
`src/review/diff-budget.ts:122-128`.

- **Problem.** When a single line is larger than `room`, two things happen:
  - The piece holding it exceeds the budget. The 300k-character line gave a 300,159-character part at a 180k
    budget.
  - When it is the hunk's first line, an extra part holding only the file header and the `@@` line is emitted, and
    that costs a whole conversation.

  A multi-MB one-line JSON or bundle not matched by `isSkippable` gives a prompt that may be rejected. That part then
  fails, and the Coverage line names it, so it is visible, not silent.
- **Fix.**
  - Don't flush when `part` is still just the header line.
  - Optionally split a single over-long line into marked chunks, for example
    `+<first 100k>` / `[line continues in the next part]`.

### L3. The hunter's multi-part prompt says "don't review their files" while the other parts are the same files
`src/agents/hunt.ts:230-242`.

- **Problem.** When one area is split into parts, `parts.length > 1` adds the multi-area preamble:
  - "Other reviewers cover the other areas, so don't review their files";
  - an "Other areas" list holding the same file names (`big.ts (part 1 of 3)`, …).

  The part note then says "Review every line of it". For a file split across parts the instructions contradict each
  other, and a model may skip the file it was given.
- **Fix.** List the other parts separately: "other parts of your area (same files, other hunks)". Say "don't review
  their files" only for files that aren't in this part.

### L4. A failed focused check is warned about twice at the top of the summary
`src/review/render.ts:355-356` and `:363`.

- **Problem.** The new coverage line already says "focused check(s) that didn't complete: …". The old
  `> ⚠️ Focused check(s) failed: …` line was kept, so the same names appear in two warnings.
- **Fix.** Drop the old line. Or keep it only for `failedBlocking`, where a gate-relevant failure deserves its own
  line.

### L5. The L1 fix also rejects suggestions that are wholly flush-left whose later lines stay indented
`src/review/suggestion.ts:63-68`.

- **Problem.** "Lines 2..n all indented ≥ the range's indent" is read as "only the first line was stripped". A
  wholly flush-left multi-line statement whose continuation lines never go back to column 0 (arguments, chained
  calls) fits that test too.
- **Trigger.** Range `    result = compute(` / `        a,` / `        b)`; suggestion `result = compute(` / `    a,` /
  `    c)`. The result is `{ok:false, why:"indent"}` (verified). The fix is no longer offered one-click, but nothing
  wrong is offered.
- **Fix.** Compare with the original range:
  - if the suggestion's rest-indent minus the original's rest-indent equals `-want.length`, the suggestion is
    wholly flush-left: prefix every line;
  - if they are equal, only the first line was stripped: prefix only the first line;
  - otherwise reject.

### L6. The M3 wording now contradicts itself for vendored or legacy code a PR touches incidentally; HANDOFF is stale
- `src/agents/evidence.ts:23-27`.
- `HANDOFF.md:98` (states the old rule: "off-by-default … is unusual").

- **Problem.**
  - Sentence 1 rates existing code "that this PR isn't adding or changing *as its purpose*" as unusual, vendored
    copies included.
  - Sentence 2 says "The PR's own new or changed code is never unusual for that reason". It drops the "as its
    purpose" qualifier.
  - Every finding is about changed code, so a codemod, a formatting pass or a bulk rename that touches `vendor/` or
    legacy paths now falls under both rules.
- **Fix.** Write "The code this PR adds, or changes as its purpose, is never unusual …", and update the HANDOFF
  bullet to the new rule.

### L7. Legacy aiReview: a failed part still counts its reviewer as having re-run, which feeds "possibly fixed"
`src/review/pipeline.ts:403`, used by `aggregate.ts:186-191`.

- **Problem.** `ranOrigins` includes `ai:main` (or `ai:batch`) if any one of its parts finished. An open AI finding
  in a file whose part failed, and so wasn't re-found, is then moved to `unknown` (possibly fixed).
  - For batches this predates the branch.
  - For `main` it is new: main used to be a single conversation.

  This affects the legacy pipeline only.
- **Fix.** Add `ai:<reviewer>` only when every one of that reviewer's results is `done`, as `funnelOutcome` does for
  the hunter.

---

## Checked and fine

- **`splitDiff` loses and duplicates nothing.** At budgets of 180k, 70k, 50k and 20k, every file's body lines come
  back complete and in order, and file headers are repeated per part. The diff had 9 files and 2.5 MB. Cases:
  - many-hunk, huge single hunk, deletion, rename with edits, binary, mode change;
  - a `\ No newline` marker (it stays with its hunk at hunk splits, and keeps its order at line splits);
  - C-quoted tab and UTF-8 paths (unquoted correctly).

  Sections start only at `^diff --git`, and hunks split only at `\n@@ `. Content lines are always prefixed, so
  neither split can fire inside content. No part has an empty hunk except in the L2 case.
- **Durable keys.**
  - Hunter `${key}-a${i}`, design `design:conv:${i}` with `design:${headSha}:${i}[:rN]`, aiReview `ai-${id}-p${k}`
    and `ai-main-p${k}`, and check job 0 (same key as before) are unique within a task. They are stable across
    reruns, because the git diff and the planned areas are deterministic.
  - `runSubagent`'s `:result` memo stops a finished part from being re-run or charged twice.
  - Failed parts bump a failure round, so a rerun gets a fresh request.
  - Token and USD totals are rebuilt per run from memoized results, so nothing is double-counted.
  - The exception is M1, where the input behind a key changes.
- **Failed parts surface.**
  - Hunter: a part failure gives `partial` or `failed` with the part name. It reaches `ai.detail` and so the
    coverage line, and `ranOrigins` drops `ai:hunt`.
  - Design: a part failure gives `degraded` with "N/M area(s) failed"; all failing gives `failed`.
  - Checks: a part failure gives `fail()`, the check is not memoized, it reruns, and its findings so far still count.
  - aiReview: failures go into `detail`.
  - None of these fails open. LLM checks are not deterministic, so they never block, as before.
- **Merging across parts.**
  - Findings keep absolute `path:line` from the model and are anchored against the full PR diff, as before.
  - Hunter rows keep `areaId` and the area name, so the per-area cap and labels are per area, not per part.
  - Duplicates from two parts of one file are left to the consolidator. When consolidation fails, findings at the
    same anchor are still grouped into one comment.
- **First-review fixes.**
  - **M1.** Worth a look is ranked by importance, then grouped by file. `rank` and `verified` are carried, and the
    check-run rest and minor lists use the same order.
  - **M2.** Resolved threads leave Fix before merge, blocking ones stay, and a count line is shown. Threads are read
    when any open entry has a comment, and a failed optional read is non-fatal.
  - **M3.** The wording is narrowed; see L6 for the remaining contradiction.
  - **L1.** Partly fixed: no more over-indenting, but see L5.
  - **L2.** `fixListed` from `nextLedger` (comment or `inSummary`) keeps rows out of Worth a look and the minor
    lists. `inSummary` is set only for would-be-inline rows (`agg.summaryOnly`), not for every summary placement.
  - **L3.** Unverified high and critical AI claims are listed in Worth a look, with the right note.
- **Check-run budget (`fitSections`).**
  - Water-filling by weight is correct. Each section's header and count are reserved; output stays at or under 55k
    before the scanner lines.
  - `renderCheck` caps at 60k (65,535 limit). `blockUnits` never cuts a `<details>` block apart.
- **Coverage line.**
  - The `!ai.detail.includes("verifier")` guard avoids a double verifier mention.
  - Excluded and generated files are described as skipped on purpose.
- **Parallelism.**
  - The hunter keeps `HUNT_PARALLEL` and design keeps `BB_DESIGN_PARALLEL`.
  - aiReview main parts start together but wait on `admission.with` slots, so provider concurrency is unchanged.
  - The concern is volume and sequential latency (M3), not concurrency.
- **The verifier still uses `fitDiff`.** It checks claims, not the change, so that is fine. The same goes for the lead
  stat at `review.ts:869`.
