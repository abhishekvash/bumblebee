# Review: round-3 product changes (`main..abhishekvash/r3-product`)

Reviewer: Opus, read-only. Scope: the 9 commits from ca8f181 to 07cc838. Intent: `plans/r3-product.md` on the branch;
problem statement: `audit-product.md` sections 2–3. Line numbers below are for the branch (`07cc838`).

How I checked:
- I read every hunk and the code around it: aggregate, gate, ledger update and publish in `review.ts`, the outbox,
  `reply.ts` thread handling, the verifier's check building, `applyFunnel`, consolidation placements, and `fingerprint`.
- I used a detached scratch worktree (`~/bbscratch/review-product`). `npx tsc --noEmit` is clean apart from the
  missing gitignored `vendor/pi-claude-code/dist`. `npx biome check src` is clean.
- Throwaway scripts rendered a realistic summary and check run: 27 inline/blocking ledger rows, 100+ funnel rows of
  every tier, a 3-area design report and 5 scanners. A stress case used 400 open entries, 300 + 300 funnel rows, a 20k
  design block and 100 + 100 fixed entries. Other scripts ran 18 cases through `fitSuggestion` and a Worth-a-look cap
  case.
- No model calls and no Bumblebee runs.

Counts: **0 high · 3 medium · 3 low.**

---

## Medium

### M1. "Worth a look" picks its 25 rows by file order, not by importance
`src/review/render.ts:188-199` (`byFile`), used at `render.ts:369-373`.

- **Problem.** The list is sorted for display first: files by their worst severity, then by path; rows within a file
  by severity, then line. The cap of 25 then takes the first 25 rows of that display order. So:
  - Among files with the same worst severity, the shown rows are the alphabetically first files' rows.
  - Every row of a file whose worst row is high (lows included) comes before any row of a file whose worst row is
    medium.
  - The consolidator's `meta.rank` is not carried into `FunnelRow`. Nothing prefers confirmed rows over unverified
    hunter rows.
- **Trigger.** A scratch render: `src/a.ts` has 1 hunter high and 24 unverified hunter lows; `src/b.ts` and
  `src/z.ts` have 11 confirmed mediums between them. The PR shows the 25 `a.ts` rows: 1 high, 24 lows, 0 mediums.
  All 11 confirmed mediums go to the check run. In the realistic render, 50 eligible rows across 8 files showed
  `Dockerfile`, `src/agents/…`, `src/config/…` and `src/durable/…`, and cut `src/github/…`, `src/review/…` and
  `src/scanners/…` only because of where they sort. This works against the audit's aim (keep about 66 actionable
  mediums visible, and the best 25 of them first).
- **Fix.** Select first, then group:
  1. Rank all `review` rows by severity, then confirmed before unverified, then consolidator rank (add
     `rank?: number` to `FunnelRow` from `meta.rank`), then path and line.
  2. Take the top `WORTH_ROWS` rows that fit the budget.
  3. Pass only that set to `byFile`/`groupedLines` for display, and group the remainder by file in the check run.

  `fitRows` already supports this: give it the ranked rows, and have its render callback call `groupedLines(byFile(xs))`.

### M2. "Fix before merge" never shrinks when a developer resolves or dismisses a thread
`src/review/render.ts:343-344`; threads are fetched only conditionally at `src/durable/tasks/review.ts:585`.

- **Problem.** The list is every open ledger entry with a `commentId`, from every run. The ledger leaves `open` only
  in these ways:
  - a scanner or deterministic check stops reporting it (fixed);
  - an AI origin re-reviews the file and doesn't report it again (possibly fixed);
  - a waiver;
  - a reply with the false-positive command (suppressed).

  Resolving the thread in GitHub's UI ("won't fix", "done differently", "discussed") changes nothing. Neither does a
  plain reply that disagrees. `isResolved` is read only to skip auto-resolving (`review.ts:634`), and threads are not
  even fetched unless this run posted or fixed something. Before this branch these entries were only a number ("572
  open"). Now each is a bold row under "**N to fix before merge**", the first thing on the page.
- **Trigger.** Run 1 posts 10 AI comments. The author fixes 4 in other files, which the next delta doesn't touch, so
  the AI never re-reviews them. They resolve those 4 threads and resolve 3 more as "won't fix". On every later run
  the summary still says "10 to fix before merge" and links all 10 resolved threads. Developers learn to ignore the
  headline list.
- **Fix.**
  1. Always fetch `reviewThreads` in publish when the ledger has any open entry with a `threadId`. It is one GraphQL
     call.
  2. Leave out of Fix before merge any entry whose thread `isResolved`, or show those under one collapsed line
     "Resolved by you (N)".
  3. Optionally also count them out of `N to fix`.

  Blocking entries must stay listed even when their thread is resolved, because the gate still fails on them.

### M3. The new reach rule makes the PR's own new code "unusual", so real bugs in it drop to low and leave the PR
`src/agents/evidence.ts:21-27` (`FACTS_GUIDE`, shared by the verifier and the hunter).

- **Problem.** These now count as `unusual`, after "grep for the callers":
  - "code nothing calls";
  - "features behind an off-by-default flag or config";
  - "dev-only tooling (scripts, debug or dry-run commands …)";
  - "legacy or fallback paths".

  `broken × unusual = low` and `degraded × unusual = low`, so such findings fall out of inline placement and out of
  Worth a look, into the check run. Only `security`/`data_loss × unusual = medium` stay visible. Code that grep shows
  no caller for, or that sits behind a flag, is very often exactly what the PR is adding:
  - a new exported function or a library's public API, whose callers are outside the repo;
  - handlers reached through framework dispatch that grep can't see: routes registered by file name, decorators,
    DI, URL configs, CLI entry points, React components mounted by a router;
  - the first PR of a stack, whose callers land in the next PR;
  - a new feature merged dark behind an off-by-default flag;
  - CI, release or migration scripts that the "dev-only tooling" wording also covers;
  - and "fallback paths" can be read as any error-handling path, which is where many real bugs are.

  The audit's noise came from vendored, unused and legacy code that the PR only touched incidentally. The wording
  doesn't keep that distinction.
- **Trigger.** A PR adds `export function parseInvoice()` to a library package, with no in-repo callers yet, and a
  wrong rounding in it: confirmed, `broken`. The verifier greps, finds no caller, picks `unusual`, and the severity
  is low. Under main it would have been `normal → high` and inline. The same happens to a new route handler in
  Next.js `app/` or a Django view.
- **Fix.** Narrow the wording:

  > unusual = … OR code the product doesn't run by default **and that this PR isn't adding or changing as its
  > purpose**: vendored or third-party copies, legacy paths kept for compatibility, and dev-only tooling. Exported
  > or public API, entry points, and code reached through framework dispatch (routes, handlers, decorators,
  > registries) count as called even when grep finds no caller. A feature this PR adds behind a flag is rated as if
  > the flag were on.

  Watch the pilot's low-tier hit rate for code that is new in the PR. Without a model run this can't be measured
  here, so it is a prompt-level risk, not a measured regression.

---

## Low

### L1. Re-indenting a suggestion whose first line alone is flush-left over-indents the rest, and still offers it
`src/review/suggestion.ts:58-64`

- **Problem.** If the minimum indentation is 0, every non-empty line gets the range's indentation added. A common
  model output strips only the first line's indentation and keeps the others absolute.
- **Trigger.** The range is `    if (x) {` / `      foo();` / `    }`. The suggestion is `if (x) {` /
  `      bar();` / `    }`. The fitted text is `    if (x) {` / `          bar();` / `        }`, offered as a
  one-click change. In Python or YAML that is broken code. Main also offered it broken (first line at column 0), so
  this is not a regression, but the new step claims to fix indentation.
- **Fix.** Re-indent only when the suggestion's lines 2..n keep their relative indentation, i.e. their minimum
  indentation is below the range's own. If the first line alone is flush-left and the rest already carry the range's
  indentation, prefix only the first line, or reject with `why: "indent"`.

### L2. "Fix before merge" ignores this run's verdict on earlier inline findings, and can repeat them in "Worth a look"
`src/review/render.ts:343-344`; `src/review/funnel.ts:353-361`.

- **Problem.** The list comes from the ledger alone. Suppose a finding inlined in run 1 is re-reported (same
  fingerprint) in run 2 and this time refuted, or placed `summary` by the consolidator. It stays in Fix before merge
  with its old link. A `summary` placement also lists it in Worth a look, and a refutation lists it in the check
  run's "Refuted by Opus".
- **Trigger.** A confirmed-high finding is inline in run 1. On run 2's delta the verifier rates it confirmed medium
  and the consolidator places it `summary`. It now shows in both PR lists.
- **Fix.** In `funnelSummary`, drop rows whose fingerprint is an open ledger entry with a `commentId` (pass in the
  set). For refuted ones, either mark the Fix row "(now refuted, see check run)" or leave them, as you prefer. The
  duplicate is the part worth fixing.

### L3. Unverified high or critical claims from OCR can no longer reach the PR in any form
`src/review/funnel.ts:368-372`

- **Problem.** Every unverified OCR claim goes to `minor` or `unchecked` (check run only) whatever its severity. The
  consolidator can't inline it (`mayInline`). This includes claims from a verifier chunk that failed (`unanswered`).
  The PR shows only the generic "verifier partial" warning, or nothing when the verifier answered `unverified`.
- **Trigger.** OCR reports a critical auth bypass. The verifier's chunk for it times out (status `partial`). The
  claim is unanswered, so it is unverified and has no title. It shows in the check run as "Sol said: …", and the PR
  has no row for it.
- **Assessment.** This is the user's decision ("unverified OCR never reaches the PR"), and in run 2 unverified OCR
  rows were 3% actionable, mostly mediums. The cost is cheap to bound, though. Keep unverified OCR claims at
  high/critical in the `review` tier with the note `not verified`, as hunter rows already are. Run 2 had very few of
  these, so it doesn't bring the noise back.

---

## Checked and fine

- **The gate never fails open, and blocking items are always in Fix before merge.**
  - Gate-blocking findings are deterministic, never pre-existing (`blocking: !preexisting`), and can't be suppressed
    by a reply (`reply.ts` header). A waiver takes them out of `gate.blocking` too. So every `gate.blocking` fp is an
    `open` entry in `nextLedger`.
  - `|| blocking.has(e.fp)` lists it even with no comment and no `inSummary`. Blocking rows sort first, so the 50-row
    cap and the budget reach them last. The per-finding gate reasons are hidden from the PR only when they end with
    that finding's `[fp …]`. Incomplete scanners and failed blocking checks stay visible, and the check-run summary
    keeps every reason.
- **Old grouped threads (6a200d5).**
  - The ledger gives every member fingerprint the root's `commentId` and `threadId`. `parseFps` and the footer format
    are unchanged, so replies still see all members.
  - `threadStillOpen` still stops auto-resolving while a sibling is open, and suppression still resolves the thread
    only when no other member is open.
  - Fix before merge lists each member with the same link.
  - The outbox's dedupe goes by fingerprints in this run's comments, not by grouping. A replay that crosses the
    deploy (old run grouped as `a,b`, new run single `a`) finds `a` and `b` already posted and doesn't double-post.
- **Fingerprints with the new titles.** Unverified claims now take the verifier's title, but `applyFunnel` sets
  `fpTitle` before the rewrite. Identity, the ledger and the consolidator's mapping don't change. Only the ledger's
  display title updates.
- **Durability of the blob reads in publish.** Comment bodies may differ on a replay (`showFile` failing once), but
  the outbox keys intents by fingerprints and reconciles through the run marker. A read failure falls back to the
  text-only checks. Reads go through `git ls-tree`/`cat-file`, so symlinks can't escape.
- **Suggestions.**
  - A3 → ok. A7 → fragment, including with a trailing `// comment`. A19 → prose. A20 → placeholder.
  - Spread, Ruby `**opts`, a `"Loading..."` string, CSS, SQL, a YAML `description: Use …` line and a deletion all
    pass.
  - False rejections fall back to a plain "Possible fix" block, never a broken button. Examples: Go variadic `b...)`,
    a multi-line Python docstring starting "Return …", and a 1→6 line expansion.
  - The plain block's fence beats any backtick run, and `clean()` turns an embedded ```` ```suggestion ```` into
    `diff`.
  - LEFT-side and misaligned suggestions now show as "Possible fix" instead of disappearing. That is better.
- **Summary budgeting.** In the stress case:
  - the summary is 35k, with every list cut between rows and a `+N more` line;
  - the design block went to the check run correctly when it didn't fit (checked separately with less budget);
  - no truncated lines.

  The check run hits its 60k `cap()` and says "…773 more line(s) omitted", which is the documented last resort.
  Rows and the design block go through `clean()` (redaction, marker and suggestion neutralizing). Before this branch
  the summary rows had only the final `redactSecrets`.
- **The `exclude` path.**
  - `expandBraces` and `ocrExcludeArg` turn `{a/**,b/**}` into `a/**,b/**`. A glob with a literal comma is dropped
    from OCR and covered by the post-filter.
  - `ocrStage` filters both memo and fresh results and stores the raw result.
  - `globToRegExp` supports braces, so the post-filter matches what OCR was told.
  - betterleaks still scans excluded paths, as documented.
  - `excludeHint` is inside an `untrusted` block.
- **Hunter changes.**
  - The quote is the first *related* valid quote, in the verifier's format. It reaches the consolidator only inside
    `untrusted("findings", …)`.
  - The per-area cap is split correctly: confirmed hunter findings no longer lose slots to unverified ones.
- **Verifier changes.**
  - `unanswered` is set only for non-deterministic claims no chunk answered.
  - `refutedAt` comes from `evidence[0]`, which for a refuted claim is always a related quote.
  - Refuted quotes are no longer published.
- **Severity table.** `degraded × specific → low` is the only cell that changed. Gate bypass → `security` moves
  A19-type bugs up as intended.
- **Design section.**
  - The `<summary>` text is HTML-escaped with whitespace collapsed, so a title can't break out of the tag.
  - Blank lines surround each body, and budgeting still measures `build()` output.
  - Area renaming is deterministic. Design memo keys are by index, and the area names in a replay come from stored
    `Prepared`, so neither depends on the new names.
- **No caller left on the old signatures.** `renderSummary`, `renderCheck`, `renderComment` and `funnelSummary` each
  have one caller, and all are updated. `SummaryInput.summaryOnly` and `hidden` are gone, and `inSummary` in the
  ledger carries the same meaning.

---

## Product effect

I rendered realistic fixtures with throwaway scripts (since deleted):

- **Can a developer find what to fix quickly?** Mostly yes; this is a large improvement over main.
  - The first screen shows the honest gate line ("blocked", with the scope sentence), any warning, one count line
    ("27 to fix before merge · 50 worth a look · 82 more in the check run"), and then a linked list with ⛔ blocking
    rows first.
  - Telemetry, refuted rows and the 20k design prose are folded or gone.
  - The design section is one readable line per finding.

  Two things weaken it:
  - **M2:** the headline list keeps threads the developer already resolved.
  - **M1:** the 25 Worth-a-look rows are not the best 25.

  The list is titled "to fix before merge" while the gate line says AI findings never block. That is the approved
  wording, but on a passing gate, "27 to fix before merge" reads as a contradiction. "Open review comments (27)",
  with ⛔ rows called out as the only merge blockers, would be clearer. That is a product call, not a defect.
- **Is anything important hidden?**
  - No gate-blocking item can be missing from Fix before merge (see above).
  - What can no longer reach the PR at all: unverified OCR claims of any severity (L3), and, through M3, confirmed
    bugs in new code that the verifier rates `unusual`.
  - Confirmed lows also move to the check run, which the audit accepted.
- **Could the prompt changes drop true positives?**
  - The verifier: yes, through M3's reach wording. It is the one change with an unmeasured recall risk. Watch the
    first pilot for confirmed-low findings on newly added code.
  - The hunter: its prompt change (suggestion rule only) can't drop findings. Its cap went up, and the consolidator
    now weighs its evidence, so its recall can only rise.
  - The verifier's unverified-title rule and the gate-bypass → security rule only improve things.
- **Old grouped threads on open PRs** keep working for replies, fingerprints, resolve-on-fix and the ledger. Their
  members now appear as separate Fix-before-merge rows that link the same comment.
