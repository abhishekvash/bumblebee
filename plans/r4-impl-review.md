# Round 4 implementation review: `main..abhishekvash/r4-review-plan`

Reviewer: Opus (Orca worker, read-only). Scope: the 11 commits from `2a4d862` to `bd07daa` against
`plans/r4-review-plan.md` (including its deviations section and Appendix A), `HANDOFF.md` and the code on the branch.
Line numbers are for `bd07daa`.

How it was checked: I read the code, ran `tsc` and `biome` in a scratch worktree, and ran three throwaway checks with
no model calls:
- **Git rename pairing.** In a scratch repo, rename detection with and without a pathspec, under a low `diff.renameLimit`.
- **OCR preview.** `ocr review --preview` (1.13.13) on a pure rename, a mode-only change, an empty file, a non-ASCII
  path and a path with a space.
- **OCR review envelope.** One `ocr review` with its endpoint pointed at the unreachable `127.0.0.1:9`, so no model
  could answer, to capture the manifest for those files.

Totals: **1 high, 2 medium, 5 low, 1 pre-existing, 2 nits.**

## High

### H1. An unread file that the next push touches again never gets its earlier changes read, and nothing reports it
- **Where:** `src/review/pipeline.ts:140-142` and `src/review/plan.ts:161`.
- **Problem.** Carried paths are `unreadPaths ∩ changedPaths` **minus the delta paths**. A path that was unread last
  time and that the new push touches again is planned as an ordinary delta path, diffed from `lastReviewedSha`.
  - The hunter and OCR read only the new push's hunks of that file.
  - `planCoverage` then counts the file as read (`unread` is decided per file), so `PrState.unreadPaths` drops it.
  - The file's changes from the merge base to the last reviewed head are never read, and never named.
  - This breaks the coverage guarantee in exactly the case carry-forward exists for.
- **Trigger 1 (a failed unit).**
  1. Push 1: the hunter's unit holding `src/a.ts` fails twice, and OCR fails on that file too. Then
     `unreadPaths = ["src/a.ts"]`.
  2. Push 2 changes one line of `src/a.ts`. The review is incremental, so `carried = []`, because `src/a.ts` is in
     the delta.
  3. The hunter reads only the one-line diff and succeeds. Then `unreadPaths = []`.
- **Trigger 2 (a refused PR).**
  1. A refused (too-large) PR has every code path unread.
  2. The author pushes a fix that touches a few files and removes enough others that the PR now fits under the
     ceiling. The delta is at most 50% of the files, so the review is incremental.
  3. The touched files are reviewed only from the refused head, so their original changes are never read.
- **Fix.**
  - **Carried paths win.** In `prepare`, carry `unreadPaths ∩ changedPaths` without excluding delta paths. In
    `buildPlan`, take carried paths out of the delta set (`delta = delta − carried`, instead of `carried − delta`), so
    they are diffed whole from the merge base.
  - **OCR doesn't count for them.** OCR still reviews `deltaFrom..head` and can mark such a path `completed` after
    reading only the new hunks. So in `planCoverage`, count OCR's read only for non-carried paths (`plan.carried`):
    `unread` for a carried path must depend on the hunter alone.
  - **Fix the docs.** `HANDOFF.md:66-67` and `docs/setup.md` state the guarantee as if it held today.

## Medium

### M1. The force label can stay recorded after it is removed: a race, and missed `unlabeled` webhooks
- **Where:** `src/github/webhooks.ts:59-73`, `src/durable/router.ts:188-200`, `src/durable/tasks/review.ts:420-424`.
- **Problem 1: a race.**
  - The `labeled` path awaits a GitHub permission lookup before it routes. The `unlabeled` path routes at once.
  - If a writer adds the label and removes it within the lookup's latency, the `unlabeled` event is processed first
    (`forceLabel = null`). Then `labeled` lands (`forceLabel = { by }`).
  - The label is gone from the PR, but every later push is force-reviewed, at up to ~12 h / ~$135 each, on one Opus
    slot and one review slot.
- **Problem 2: missed removals.** GitHub doesn't redeliver failed webhooks by itself. So an `unlabeled` event lost to
  downtime leaves the PR forced indefinitely.
  - The docs (`docs/setup.md:90`) cover only a missed *add*.
  - The `ai` phase trusts `st.forceLabel` without checking the PR.
- **Trigger.** Add `bumblebee:force-review` by mistake and remove it a second later. Or remove it while the server is
  restarting.
- **Fix.** Treat the label as live state, not as a stored event.
  - In `prepare` (which already calls `gh.pull`), read the PR's current labels.
  - Count `forceLabel` only when the label is on the PR now, and clear the state otherwise.
  - Alternatively, order label events by the payload's timestamps and drop older ones. Reading the PR is simpler, and
    it also covers missed deliveries.

### M2. On a mass move, the rename limit makes the plan's invariant throw, so a forced review fails with "internal error"
- **Where:** `src/review/plan.ts:120-131,252-260,275-282`. The weights and inventory come from `areas.ts:57` and
  `pipeline.ts:21`.
- **Problem.** Rename pairs come from a whole-range diff, but unit text comes from pathspec-limited area diffs. Git skips
  inexact rename detection when there are more candidates than `diff.renameLimit` allows (default 1000).
  - On the whole diff, a moved-and-edited file is therefore `D old` plus `A new`, and both are delta paths.
  - On an area diff that holds both paths (few candidates), git **does** pair them. The section for `old` disappears
    into an `R` section keyed `new`.
  - `old` is then "in no review unit", and `buildPlan` throws. `prepare` fails through `guarded`, and the check run
    says "Bumblebee hit an internal error".
- **Evidence.** I reproduced it in a scratch repo with `diff.renameLimit=2`. The whole diff gives `D f1.txt … A g1.txt`.
  `git diff -- f1.txt g1.txt f2.txt` gives `R099 f1.txt g1.txt`.
- **Trigger.** A codemod or package move of more than ~1000 files, some of them edited. That is the case `--force`
  exists for. It fails only loudly, never silently.
- **Fix.** Make every plan diff use the same rename decision. Either:
  - pass `-c diff.renameLimit=0` (no limit) to `fileWeights`, `changedPathsOf` and `prDiff`; or
  - pass `--no-renames` to area diffs for paths not in `renamedFrom`; or
  - in `ownPath`, treat an `R` section's `rename from` path as covered when it is an area path.

## Low

### L1. A failed or partial verifier is no longer named in "Not fully reviewed"
- **Where:** `src/review/render.ts:426`.
- **Problem.** The verifier line is skipped when `s.ai.detail` mentions "verifier". It deferred to the old
  `AI review incomplete: <detail>` line, but this round removed that line (`render.ts:420-424`, replaced by the gaps).
  - Now a `failed` or `partial` verifier, whose detail `funnelOutcome` writes into `ai.detail`, shows nowhere unless
    the whole AI review failed.
  - Unanswered AI claims are still counted. Linter-only claims, as in a refused review, leave no trace.
  - The plan (§3.3) says the line keeps "verifier failed or partial".
- **Fix.** Drop the `!s.ai.detail?.includes("verifier")` condition.

### L2. The check run can't name the unread files of a big gap
- **Where:** `src/review/render.ts:385-389` with `fitSections` (`:277-310`).
- **Problem.** `gapSummary.full` renders a whole gap (every path) as **one row**. `fitSections` cuts only between rows,
  so a gap longer than its share prints as "…1 more not shown".
  - Trigger: OCR fails on a forced 40-unit review, which is one gap with ~2,000 paths and a row of ~100k characters.
  - The summary names 3 files and "+N more", and the check run names none. The count is reported, but the names
    promised by "the full list goes in the check run" are not.
- **Fix.** Emit one row per path, or per chunk of about 20 paths, each prefixed with its stage and reason.

### L3. A path that OCR doesn't list counts as outside OCR's range, so OCR coverage fails open
- **Where:** `src/review/coverage.ts:71` and `:90-91`.
- **Problem.** "Not in OCR's range" is decided by absence: from the preview, or from the manifest's lists when the
  preview failed. It isn't decided from the plan, which knows exactly which paths are carried (`plan.carried`).
  - If the preview failed and OCR's manifest has an `excluded` array but an empty or short `selected` list (OCR failed
    while planning), every code path is treated as out of range. OCR then has no gap.
  - The hunter still guards `unread`, so this is not silent data loss. But "OCR didn't read X" goes unreported.
- **Note.** I checked the common causes: non-ASCII paths, spaces, pure renames, mode-only changes and empty files are
  all listed by the 1.13.13 preview and selected by the review. The mismatch is unlikely; the fix is cheap.
- **Fix.** Skip only `plan.carried` paths. Any other code path missing from the preview or the manifest is a gap
  ("OCR coverage unknown").

### L4. A review with AI off drops the files carried from an earlier review
- **Where:** `src/review/coverage.ts:136`.
- **Problem.** `planCoverage` returns `unread: []` whenever AI is off. That includes the plan's **carried** paths, files
  an earlier AI review failed to read.
- **Trigger.** Unread files are carried into a review that runs with AI off: `ai: false` set on the default branch for
  a while, or a `--no-ai` dry run.
- **Effect.** `finish` clears `unreadPaths`. When AI is back, those files are never read, and nothing ever named them.
  The plan chose "AI off → []" for *this* review's paths, but dropping earlier obligations wasn't discussed.
- **Fix.** With AI off, return `unread: plan.carried`, or keep `PrState.unreadPaths` unchanged.

### L5. Parsing a header-only section's path is now fatal for a path containing " b/"
- **Where:** `src/review/diff-budget.ts:39`, which is now reached by `plan.ts:258`.
- **Problem.** A section without `---`/`+++` lines falls back to the `diff --git a/… b/…` header. Such sections are
  binaries, mode-only changes, empty files and pure renames.
  - The fallback uses a lazy `a/(.+?) b/` match, so a path such as `docs/plan b/diagram.png` parses wrongly.
  - Before this round that only mislabelled a section. Now `buildPlan` throws "unexpected path", and the PR's check
    shows an internal error.
- **Status.** Accepted in the plan as a risk (decision 5). Listed because the inventory already knows the exact paths.
- **Fix.** For header-only sections, match the header against the area's known paths (`a/<p> b/<p>`, or the rename
  pair) instead of regex-guessing.

## Pre-existing (not introduced here; relevant to "never fails on size")

### P1. A PR whose whole diff is over 256 MB fails its check
- **Where:** `src/review/pipeline.ts:99` and `src/git/workspace.ts:14`.
- **Problem.** `prepare` runs `prDiff(mergeBase, head)` over the whole PR, skipped files included, with
  `maxBuffer = 256 MB`. A PR adding very large generated or fixture files (each under GitHub's 100 MB limit, several
  together) throws in `prepare`, and the check fails as "internal error". `buildPlan` adds one more unrestricted delta
  diff (`plan.ts:191`).
- **Fix.** Build the whole-PR and size diffs over code paths only. Skipped and excluded files are classified from
  `--name-status`/`--numstat`, which are small.

## Nits

- **N1.** `src/review/checks.ts:15`: `prDiff` is imported but unused. `biome check src` reports 1 warning, so "biome
  clean" in the plan's verification is not exact.
- **N2.** `src/review/render.ts:356-363` and `review.ts:427`: the refused headline ("Not AI-reviewed … a maintainer can
  force …") also renders when `ai: false` is set on the default branch. There, forcing changes nothing, because
  `aiOn` stays false. Show the size headline only when AI is on.

## Checked and fine

**Inventory and the plan**
- The universe is `deltaPaths` (from `--name-status -z`) plus carried paths.
- The three classes are disjoint and asserted. Every code path must be in a non-aux unit, or `buildPlan` throws.
- `fileWeights` and `prDiff` failures now throw (the old `.catch(() => [])` is gone).
- `unitDiff` recomputes from the stored `plan.budget` and SHAs, so it never reads the environment.
- Renames pass the old path, deletions are keyed by their old path, and header-only sections are kept.
- Excluded files are never aux, and aux units count toward the ceiling.

**OCR**
- Real 1.13.13 behaviour, checked: the preview lists pure renames, mode-only changes, empty files, non-ASCII paths and
  paths with spaces under the same raw path as git. The review selects all of them, and a provider failure lists each
  under `failed: provider`. So these cases give no false OCR gaps.

**Coverage, stage by stage**
- AI off, a design triage skip, no source files, a rule check with 0 hits, and a refused review give no gaps.
- A thrown stage fails the whole `ai` phase through `settleAll` → `guarded` (fail closed); it is never a silent `null`.
- A hunter that failed with no `unitReads` gives a gap on every unit.
- Design `failed` with `unitReads` gives per-unit gaps. A design index that is only `degraded` is a telemetry note,
  not a gap.
- LLM checks: a failed job (after its retry) is a gap. A check that couldn't start is in `checks.failed`.
- The design and check expected sets match what each stage dispatched: no false gaps from empty packed units.

**Retries and durable keys**
- Hunter, design and check jobs are retried once in the task.
- `runSubagent`'s failure rounds give the retry a fresh conversation and request id. Design keeps its own four
  hash-derived keys and failure rounds.
- Keys hash the instructions plus the full input; memos are task-scoped (`runtime.memo`).
- `stage()` doesn't memoize `failed` outcomes. OCR results are memoized only when not failed, and quota waits are
  bounded.

**"Possibly fixed"**
- `reread` is per origin and per path.
- A rule check's clean scanned files count as re-read, minus files whose hit units failed.
- With AI off or a refused review, nothing turns possibly fixed: the conservative choice.

**`lastReviewedSha` and carried paths**
- `finish` advances `lastReviewedSha` under the existing generation and epoch compare-and-set, and stores `unread`.
- A full review (`full`, the over-50% fallback, a force-push, a merged base) ignores carried paths. Apart from H1 and
  L4, carried paths are diffed from the merge base in their own areas.

**The force override**
- `--force` is parsed only from `issue_comment.created` (edits are ignored), behind the existing writer check.
- It rides on `PendingReview.force`. A push replaces `pending` (`router.ts:385`), so it applies to that head only.
  `rerequested` doesn't add it.
- The label path checks the sender's permission and fails closed with a 503 when the lookup fails. A non-writer's
  label is ignored.
- PR content (title, body, commits) can't set either one. Fork authors without write access can't either.

**The per-task Opus limit**
- The task semaphore is taken before `admission.with`, and the admission pick and short sleeps happen outside it.
- No tool or subagent nests another `runSubagent` or design turn, so there is no circular wait.
- `unlimitTask` runs in `finally` only after `settleAll`, `verify` and `consolidate` have settled.
- Within the task, a waiter re-checks in a loop. Admission stays FIFO across tasks, so nothing starves. A forced review
  holds at most one Opus and one Sol slot.

**The consolidator's group and final passes**
- Groups partition the deduped findings, so there are no duplicates.
- A failed group's findings are placed by severity, never dropped.
- Final-pass merges re-point earlier `mergedInto` members to the new keeper. Floor findings keep the keeper slot
  (`qualifies`), and `maxInline` is applied once after grouping.
- Within the 600k budget it is a single pass with the old key (`${key}-${digest(fps)}`).

**The gate**
- The conclusion comes from `computeGate(scans, ledger, checks)` only.
- On a refused review, deterministic checks (blocking included) and scanners still run. Size never changes the
  conclusion, apart from P1.
- Every new failure path throws through `guarded`, which fails the check.

**Legacy retirement (V9)**
- On the branch, `rg 'aiReview|runLead|leadTurn|LeadDoc|leadConversationId|ocrPlan|batchGroups|reviewerInstructions|atlasContext|"batch"|"lead"|eval/|notInPrompt|aiCovered|p\.areas'`
  over `src docs HANDOFF.md tsconfig.json package.json spikes deploy` finds only the HANDOFF's deletion note.
- `eval/` is gone. The `pipeline: legacy` and `lead: true` warnings are in place (`repo-config.ts:144-147`).
- `npx tsc --noEmit` is clean (with the vendored `dist` present). `npx biome check src` has 0 errors and the 1 warning
  in N1.

**Appendix A**
- Every Fable and Muse finding is addressed as §10 says, with these exceptions:
  - Fable M8 and Muse H2 (carry-forward) have the hole in H1.
  - Muse H3 (partition) holds, but can now fail loudly (M2, L5).
  - Muse L7 (capped gap lines) holds in the summary, but the full list in the check run can't be shown (L2).
- Muse M6.1 was deferred, as documented (§6.15).
