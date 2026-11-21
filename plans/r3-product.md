# Round 3: product changes (W-product plan)

Scope: the 12 recommendations in section 3 of `eval/results/self-review/audit-product.md`, with the user's adjustments
(`plans/r3-product-spec.md`). This plan is written against `main` at `93b4104`, after the fixes round (bd1067b).
Line numbers are for that commit.

Verification rules for phase 2:
- No tests and no test framework.
- Behaviour is checked with throwaway `node` scripts (Node 26 runs `.ts` directly), in a scratch directory under `~/`.
  These scripts are not committed.
- `npx tsc --noEmit` and `npx biome check src` must be clean before each commit.
- No Bumblebee review runs and no model calls.

## Facts checked before planning

- **Config file name.** The spec says `.bumblebee.yml`, but repo config lives in `.bumblebee/config.yml`
  (`src/config/repo-config.ts:1-4`, `docs/setup.md:93`). The plan documents `exclude` there.
- **Hunter and the inline floor.** A confirmed hunter finding at high or above is already an inline floor:
  `mustInline` checks `verify === "confirmed"` whatever the source (`consolidate.ts:148-151`). What the hunter really
  lacks is in what the consolidator sees. `describe()` prints `evidence:` only from `meta.quote`
  (`consolidate.ts:103`), and hunter findings never set `meta.quote` (`hunt.ts:263-282`). So the consolidator sees
  hunter claims with no evidence, while OCR claims come with the verifier's quote.
- **OCR's `--exclude` matcher.** I tested `ocr delegate preview` (no model involved) in a scratch repo.
  - OCR anchors patterns at the repo root, the same way our `globToRegExp` does: `*.py` matches only at the root,
    `src/*`, `src/**`, `**/jev.py` and `src/**/*.py` behave like ours, and `/x` and `dir/` match nothing.
  - OCR does not support braces. We also join the globs with `,`, so `{a/**,b/**}` reaches OCR as two broken
    patterns, `{a/**` and `b/**}`.
  - So a brace glob in `exclude` is honoured by checks, design, areas, hunter and scanners, but not by OCR. That is
    the one real gap found for item 11.
  - OCR also has built-in excludes of its own (`vendor/`, `*.min.js`), which only exclude more.
- **No title from OCR.** OCR's JSON has no title field (`OcrComment`, `ocr-review.ts:23-32`). Audit #9's "use OCR's
  own title" option doesn't exist.
- **Linters.** fallow, ruff and hadolint are gone (`repo-config.ts:63` only warns about the old keys). The remaining
  advisory scanners are zizmor and actionlint (`policy.ts:47-48`, `security: false`).

---

## 1. Lead the sticky summary with "Fix before merge"

**Files.**
- `src/review/render.ts`: `renderSummary`, `SummaryInput`, and a new helper `fixRows`.
- `src/durable/tasks/review.ts`: the publish phase, which builds `SummaryInput` (around lines 620-676).

**Change.**
- `SummaryInput` gains `pr: { owner: string; repo: string; number: number }`, used to build comment links.
  `review.ts` already has these values from `parsePrKey(input.pr)`.
- **"Fix before merge (N)"**, built from the ledger, not from this run's fresh findings, because the summary is
  rebuilt on every run:
  - It takes `openEntries.filter(e => e.commentId !== null || e.inSummary || blockingFps.has(e.fp))`, where
    `blockingFps = new Set(gate.blocking.map(b => b.fp))`.
  - `inSummary` is already true exactly for findings that should have been inline but couldn't be anchored, or that
    GitHub rejected (`review.ts:573,598`). Those belong in the list too, with no link.
  - This replaces the two sections "Not on a commented line" and "Still open from earlier reviews, not on a
    commented line" (`render.ts:237-257`). Their rows are a subset of this list.
  - Sort order: blocking first, then severity (high to low), then path, then line.
  - Row format: `- ⛔ 🟠 **<title>** · [\`path:line\`](https://github.com/o/r/pull/n#discussion_r<commentId>) · <source>`.
    - The ⛔ appears only on blocking rows.
    - The link uses the same URL form as `reply.ts:328`. Rows without a comment show plain `` `path:line` ``.
    - `<source>` is a short label from `e.origin`: the scanner name, `AI`, `check <name>`, or `design`.
  - Titles go through `clean()` (redaction, marker and suggestion-fence neutralizing). Today the summary rows only
    get the final `redactSecrets`, so a model title holding `<!-- bb:summary -->` survives. This fixes that.
  - Cap: 50 rows (`FIX_ROWS = 50`). The rest go to the check run (see item 12).
- **Gate line**, rewritten:
  - success: `**Merge gate: ✅ passed.** It checks only blocking scanners (secrets, new vulnerable dependencies,
    curated security rules) and blocking focused checks. AI findings are advisory and never block.`
  - failure: `**Merge gate: ⛔ blocked.**` with the same scope sentence. Then:
    - N blocking finding(s) (listed under Fix before merge);
    - bullets for incomplete scanners and checks only. The per-finding gate reasons are dropped here because those
      findings are now rows in the list. `renderCheck` keeps every reason in the check run's summary field.
  - neutral: `**Merge gate: ⚪ neutral** (paused).`
  - The head SHA and policy version move to a `<sub>` line under the gate line.
- **Count line** under the gate: `**N to fix before merge** · M worth a look · K more in the check run`.
  - M is the number of eligible Worth-a-look rows (item 2).
  - K covers minor, unchecked and refuted rows, plus anything over a cap.
  - The old `### Findings` line ("30 new inline comment(s) · 572 open · 542 below threshold") goes. The count of
    inline comments posted this run moves into the telemetry.
- **Warnings stay visible**, as `>` lines right after the count line:
  - the AI review failed (`ai.status === "failed"`, or a `detail`);
  - the verifier failed or was partial. New wording: "unchecked claims are listed in the check run";
  - consolidation failed;
  - the design sweep is degraded;
  - the stack nudge;
  - config problems (base branch), at most 10 rows.
- **`<details><summary>How this review ran</summary>`** holds the pipeline telemetry, all of it today's text:
  - the reviewer and finding counts;
  - the area list;
  - the nested "Not AI-reviewed" list of skipped files;
  - claims checked (confirmed / unverified / refuted counts);
  - the hunter line;
  - the "not in prompt" count;
  - "duplicates merged";
  - the focused checks that ran (failed ones stay visible as a warning);
  - inline comments posted this run;
  - the cost line.

New section order:
1. header;
2. gate line, then waivers;
3. warnings;
4. count line;
5. Fix before merge;
6. Worth a look;
7. Design;
8. Fixed since last review / Possibly fixed;
9. Scanners table;
10. How this review ran;
11. reviewed-SHAs footer.

**Risk.**
- Layout only. Recall and the gate are unchanged.
- Including `inSummary` rows assumes the flag means "would have been inline", which holds today (it is set only from
  `agg.summaryOnly` and rejected comments).
- An open entry whose comment came from an earlier run stays listed until it is fixed, suppressed or waived. That is
  intended: the thread is still open.

**Verify.** A scratch script calls `renderSummary` with these fixtures and checks the output:
- 3 inline entries (one blocking, one with no commentId and `inSummary`), plus a waived and a suppressed entry
  (which must not be listed);
- gate success, failure and neutral;
- a verifier failure (the warning must be visible);
- the link form, the sort order, and the folded telemetry.

**Disagreement.**
- The audit's count line says "N minor (in the check run)". I count everything not shown in the PR (minor,
  unchecked, refuted and overflow) as "more in the check run", so the number matches what the check run actually
  holds.

---

## 2. Tier and cap "Worth a look"

**Files.**
- `src/review/funnel.ts`: `funnelSummary`, `FunnelRow`.
- `src/review/render.ts`: `FunnelSummary`, a new `groupedRows` helper, and the summary and check text.

**Change.**
- `FunnelRow` becomes
  `{ title, path, line, severity, source, verify?: string, reason?: string, unanswered?: boolean }`.
  - `source` is a readable label made with the same logic as `originLabel`, refactored to take a `Finding`, for
    example "Sol, verified by Opus" or "Opus".
- `funnelSummary` sorts today's review-list candidates into three tiers. The candidate filter itself
  (`funnel.ts:311-321`) is unchanged.
  - `review`, shown in the PR:
    - `origin.kind === "ai" && reviewer === "hunt"` (confirmed or unverified, as the user approved); or
    - `verify === "confirmed"` and severity at least medium (OCR and LLM checks).
  - `minor`, check run only: everything else. That is:
    - confirmed lows;
    - unverified OCR and unverified LLM-check claims;
    - advisory linter rows (zizmor, actionlint), whatever their status.
  - `refuted`, check run only: the refuted rows (item 3).
- Rendering for `review`, in `groupedRows(rows, cap)`:
  - Group rows by file. Files are ordered by their worst severity, then by path. Within a file, rows are ordered by
    severity, then line.
  - Each file gets a header line `**\`path\`**`.
  - Each row is `- 🟡 **title** · L123 · <source>`, plus ` · not verified` for an unverified hunter row.
  - The cap counts rows (`WORTH_ROWS = 25`). It cuts at a row boundary and returns the rest, which is rendered in the
    check run under the same file headers.
  - The rows stay inside `<details><summary>Worth a look (M)</summary>`. Fix before merge is the expanded lead, and a
    25-row list left open would push the design section and scanners off the first screen.
- Check run: "Worth a look: the rest", then "Minor and unverified (K)", both grouped by file and in the same row
  format. Unverified rows with no verifier title are listed separately (item 9).

**Risk.**
- About 8 actionable lows per run-2-sized PR leave the PR view. They stay one click away in the check run (the
  audit's accepted trade-off).
- When the verifier fails completely, every OCR claim is unverified, so OCR shows nothing in the PR except inline
  floors (there are none, since nothing is confirmed). The visible warning (item 1) says so and points to the check
  run. I accept this: unverified OCR rows were 62% noise.

**Verify.** A scratch script with 300 synthetic rows across sources and verdicts checks:
- tier counts;
- exactly 25 rows shown, grouped and sorted;
- "+N more in the check run" matches the rows left over;
- the check text holds all of them.

**Disagreement.**
- The audit expects about 66 actionable rows to stay visible. Item 4 moves `degraded × specific` mediums to low,
  so the eligible medium set will be smaller than run 2's 110. That is intended, since 47 of 110 mediums were noise.

---

## 3. Hide the refuted list from the PR

**Files.**
- `src/review/funnel.ts`: `funnelSummary` (refuted rows), `applyFunnel` (meta).
- `src/review/render.ts`.

**Change.**
- `render.ts:207-216` (the Refuted `<details>`) goes. The count stays in the telemetry claims line.
- The refuted rows go to the check run under "Refuted by Opus (N)", with the reason in words:
  - `handled_at` → "already handled at `path:line`";
  - `not_a_defect` → "intended behaviour, see `path:line`";
  - anything else → "refuted, see `path:line`".
  - `path:line` comes from a new `meta.refutedAt` (`${ev.path}:${ev.startLine}`), set in `applyFunnel` from the first
    relevant evidence entry.
- The raw quote is no longer published at all.
- (`duplicate_of` never ends as refuted: `verify.ts:337-338` turns it into confirmed or unverified.)

**Risk.** A wrongly refuted claim is less visible. Run 2 and the PR #38 eval had none.

**Verify.** The same scratch script: no "Refuted" text in the summary, and the check text holds reasons in words with
no quote fragments.

---

## 4. Verifier: reach, the severity table, gate bypass as security

**Files.**
- `src/agents/evidence.ts`: `FACTS_GUIDE` and `TABLE`, shared by the verifier and the hunter.
- `src/agents/verify.ts`: `INSTRUCTIONS`.

**Change.**
- `FACTS_GUIDE` reach becomes:
  > reach: normal = on a common user or caller path in the product's default configuration; specific = needs a
  > particular but realistic sequence, timing or input (double click, slow network, reopening a dialog, an empty
  > list); unusual = rare environment, misconfiguration or misuse, OR code the product doesn't run by default:
  > vendored or third-party copies, code nothing calls, legacy or fallback paths kept for compatibility, features
  > behind an off-by-default flag or config, and dev-only tooling (scripts, debug or dry-run commands only the repo's
  > own developers run). Before choosing reach, grep for the callers of the code involved and check the flags or
  > config that enable it; say what you found in the trigger.
- `FACTS_GUIDE` impact `security` becomes:
  > security = exposure or bypass, including anything that lets a merge gate, required check, permission or access
  > control pass without actually running or checking.
- `TABLE.degraded.specific`: `medium` → `low`.
- `verify.ts` INSTRUCTIONS, in the confirmed bullet: "…reach (grep callers first: see below) and impact…". This is a
  one-word pointer. The rule itself lives in FACTS_GUIDE, so the hunter gets it too.
- Optional, cheap, and it ties into item 11: when `p.base.config.exclude` is non-empty, `verifyStage` and `huntStage`
  add one input block:
  `Paths the repo excludes from review (vendored or reference code; callers that exist only there don't make a path
  common):` followed by `untrusted("exclude", globs.join("\n"))`.
  - The value comes from base-branch config, but it is still repo text, so it goes in an untrusted block.
  - It changes the memo key inputs for the hunter and the verifier. That is fine, since keys are per head SHA.

**Risk.**
- A real perf issue on a specific path drops to low and leaves the PR view (it stays in the check run). On a normal
  path it stays medium.
- Calling dev-only tooling "unusual" is wrong for a repo whose product *is* a CLI. The wording limits it to tooling
  "only the repo's own developers run".
- Security issues in unusual code still rate medium (`security.unusual`), so they stay visible.

**Verify.**
- Read the prompts back with a script that prints `FACTS_GUIDE`.
- Assert `severityOf("specific", "degraded") === "low"` and that every other cell is unchanged.
- No model run. The effect shows in the pilot or the next eval.

**Disagreement.**
- The audit wants the verifier to "rate performance-only issues low". `degraded` covers more than performance
  (duplicated or confusing behaviour). I keep the table change the user approved (`degraded × specific` only) and
  don't add a perf-specific rule. `degraded × normal` stays medium.

---

## 5. Design section: one line per finding, full text folded

**Files.** `src/checks/design/report.ts`, `composeDesign` → `build` (lines 115-124). The cap and the whole-finding
budget logic are not touched (B101, the other worker's).

**Change.**
- In `build`, each kept finding's text becomes:
  `<details><summary>[lens] title · path:Lline · cost</summary>\n\n${text}\n\n</details>`.
  - The summary text is HTML-escaped (`& < > "`). Title and path are model or PR text, and `<summary>` is raw HTML.
- When an area has findings, its preamble is folded too: `<details><summary>Reviewer's overview</summary>…</details>`.
  When there are no findings, it is shown as today (the verdict).
- The `#### Area: name` headers stay for multi-area PRs.
- Budget accounting already measures `build()` output, so the wrappers are counted. A single over-budget finding
  is still shortened inside its own `<details>`.

**Risk.** GitHub needs a blank line after `</summary>` and before `</details>` for the markdown inside to render; the
template includes both. Nesting under the summary's own sections is fine.

**Verify.** A scratch script calls `composeDesign` with 3 areas × 4 findings. It checks:
- 7 `<details>` blocks;
- escaped `<` in a title;
- the visible text (everything outside `<details>` bodies) is about 1.5k characters for 7 findings.

**Disagreement / not done.** The audit's "give areas unique names (not `src` ×4)" is outside this item's adjusted
scope ("you only change how each finding is rendered"). Left for later and noted here.

---

## 6. Offer a GitHub suggestion only when it is real replacement code

**Files.**
- `src/agents/verify.ts`: INSTRUCTIONS, the rewrite paragraph.
- `src/agents/hunt.ts`: INSTRUCTIONS, the "Each finding" paragraph.
- New `src/review/suggestion.ts`: `fitSuggestion`.
- `src/review/render.ts`: `renderComment`.
- `src/durable/tasks/review.ts`: publish, where it reads the original lines.

**Change.**
- **Prompt rule**, in both the verifier and the hunter: "A suggestion is the complete replacement text for exactly
  lines start..end of the finding, as it should appear in the file: valid code with its indentation, no placeholders
  (`...`, `…`, `// rest unchanged`), no prose. If you can't give that, leave the suggestion out and describe the fix
  in the body."
  - This replaces "Keep a code suggestion only when it is small and certainly correct" with a stricter rule.
- **Harness check**: `fitSuggestion(s, { path, original?: string[] })` returns
  `{ ok: true; text } | { ok: false; why }`. It rejects:
  - **Placeholders**, any of:
    - a line that is only `...` or `…`, optionally after a comment marker (`//`, `#`, `/*`, `<!--`);
    - `...` or `…` directly followed by `)`, `]`, `}`, `,` or `;`, as in A20's `new ProviderCooling(...)`;
    - `...` or `…` followed by "rest", "existing", "unchanged", "same" or "other".
    - JS spread (`...args`, `...(x)`) is not matched.
  - **Prose**, for code files only (not `.md`, `.txt`, `.rst`, `.adoc`), either of:
    - a non-comment line starting with an imperative English word (`Replace|Use|Add|Remove|Change|Move|Wrap|Call|
      Consider|Instead|Ensure|Make|Keep|Set`) followed by a space and a lowercase word. A19's "Replace the
      `continue` with…" hits this.
    - no non-comment line containing any of `;{}()[]=<>:`, while some line has at least 5 words.
  - **Implausible size**: the line count is more than 3× or less than ⅓ of the range's, and differs from it by more
    than 4 lines. An empty suggestion (a deletion) is allowed.
  - **Fragment**, only when `original` is known: the range's last non-empty line ends in `,` or `;` and the
    suggestion's last non-empty line doesn't end in the same character. A7's bare regex in an array hits this.
  - **Re-indent instead of rejecting**, when `original` is known: if the suggestion's minimum indentation is 0 and
    the original first line is indented, prefix every non-empty line with the original's leading whitespace. This
    makes A3-style one-liners land at the right indentation.
- **`renderComment(group, runId, original?)`**:
  - When `suggestionApplies` holds and `fitSuggestion(...).ok`, it renders the ```` ```suggestion ```` block with
    the fitted text, as today.
  - Otherwise, when a suggestion exists, it renders `Possible fix:` plus a plain fence with no language. The fence
    is one backtick longer than any backtick run in the text. The content goes through `clean()`.
  - Today a suggestion containing a fence line is dropped entirely (`render.ts:86`). It now shows as the plain block
    too.
- **`review.ts` publish**: before building `comments`, read the head blob once per path for inline groups whose
  first member has a suggestion: `showFile(p.mirror, p.headSha, path)`, cached in a Map. Pass
  `lines.slice(startLine - 1, endLine)`.
  - `showFile` goes through git, so symlinks can't escape the worktree.
  - If the read fails, it passes `undefined`, and only the text checks apply.

**Risk.**
- Heuristics can reject a good suggestion, which then shows as a plain block: fewer one-click fixes, never a broken
  one. The audit accepts this trade.
- The re-indent touches only suggestions with zero indentation.
- Reading blobs adds one `git cat-file` per inline file with a suggestion: negligible.

**Verify.** A scratch script runs `fitSuggestion` on the four run-2 suggestions, copied from
`eval/results/self-review/run2-review.md`, with their original lines from the snapshot (or reconstructed):
- A3 → ok, re-indented;
- A7 → fragment;
- A19 → prose;
- A20 → placeholder.

It also checks a spread `...args` (ok), a Python `if a and b and c:` (ok), a `.md` prose suggestion (ok), and an
empty deletion (ok). `renderComment` must never emit two `suggestion` fences.

**Disagreement.**
- The audit's "no code punctuation" alone would reject Python one-liners like `return x if y else z` that have no
  `;{}()=` characters. Hence the two-part prose rule: an imperative first word, or no code punctuation including `:`
  together with a line of at least 5 words.

---

## 7. Scanner table: advisory vs blocking (linters already removed)

**Files.** `src/review/render.ts`, `renderSummary` (table) and `renderCheck` (scanner list).

**Change.**
- The heading `### Security scanners` becomes `### Scanners`.
- The table gets a `role` column: `blocks merge` when `sc.security` is true, else `advisory`. Each `ScanResult`
  already carries `security` from `POLICIES`. betterleaks, osv and opengrep block; zizmor and actionlint are
  advisory.
- Opengrep's cell reads `blocks merge (curated rules)`, since only `bumblebee.blocking.*` rules block
  (`policy.ts:33-39`).
- The check run's scanner lines get the same role: `- zizmor (advisory): ok, 3 finding(s)`.

**Risk.** None.

**Verify.** Scratch render with five scans.

**Disagreement.**
- The audit's ruff list-literal rule is moot: ruff was removed in the fixes round.
- The audit's "fallow per-file count" is moot for the same reason.

---

## 8. Distinct defects get their own thread

**Files.**
- `src/review/aggregate.ts`: the grouping key (lines 218-229).
- `src/review/render.ts`: `renderComment` (lines 88-91).

**Change.**
- The group key is `fp|${p.fp}` for every finding, not just deterministic ones. So each visible finding gets its own
  thread.
- Findings the consolidator merged by root cause are already folded: merged members get `placement: "merged"` and
  are hidden (`aggregate.ts:143-146`). The keeper's comment carries the consolidator's merged title and body
  (`applyConsolidation`). "One thread only when the consolidator merged them" is therefore exactly the existing
  merge path.
- `renderComment` drops the title-only footnote. If a group ever has more than one member (an old caller), each
  extra member is rendered as `#### <title>` plus its full body, not a one-line footnote.
- `CommentGroup` keeps its `members` array. The outbox, the ledger thread mapping and reply handling of multi-fp
  threads from earlier runs stay unchanged.

**Risk.**
- Slightly more comments: 6 in run 2.
- The legacy pipeline (`pipeline: legacy`, no consolidator) also loses its same-hunk grouping. Legacy is off by
  default, and a separate thread per distinct defect is the point of the change.
- Existing grouped threads on open PRs keep working (`reply.ts:182-192` handles multi-fp threads).

**Verify.** A scratch `aggregate()` call with two OCR findings, same rule, same hunk, different titles, gives two
groups. Then the same with one placed `merged` into the other, which gives one group.

---

## 9. Unverified OCR claims get real titles (or no user-visible title)

**Files.**
- `src/agents/verify.ts`: INSTRUCTIONS, and the fill-in loop for unanswered claims.
- `src/review/funnel.ts`: `applyFunnel`, `funnelSummary`.
- `src/review/render.ts`: the check-run section.

**Change.**
- **Prompt.** "For every claim you mark confirmed or unverified, give a title (at most 12 words, names the defect the
  claim describes). Rewrite the body only for confirmed claims."
- **`applyFunnel`.** For `c.status === "unverified"`, apply `c.title` when present. `fpTitle` is already kept, so the
  fingerprint doesn't change. The body is not touched.
- **Claims no chunk answered** (`verify.ts:356-360`) get `unanswered: true` on their `Check`. `applyFunnel` copies it
  to `meta.unanswered`.
- **Check run.** Unverified rows with no verifier title (`meta.unanswered`, or no `c.title`) are listed under "Not
  checked by the verifier (N)" as `- \`path:line\` · Sol said: “<first sentence>”`. That labels them as the
  reviewer's words, not a title.
  - They never appear in the PR anyway: unverified OCR is check-run-only after item 2.

**Risk.**
- The verifier spends a few more output tokens per unverified claim.
- If the model ignores the rule, the fallback is the honest "Sol said" row.

**Verify.** A scratch `applyFunnel` with a fake `VerifyOutcome` checks three cases:
- an unverified claim with a title: retitled, same fingerprint;
- an unanswered claim: `meta.unanswered`;
- in the rendered check text, each lands in the right section.

**Disagreement.** OCR has no title field (see Facts), so the audit's second option doesn't exist.

---

## 10. Give the hunter a way inline

**Files.**
- `src/agents/hunt.ts`: the findings loop (lines 255-282).
- `src/agents/consolidate.ts`: INSTRUCTIONS and `describe`.
- `src/review/funnel.ts`: `applyFunnel` (meta.trigger) and `HUNT_CAP_PER_AREA`.

**Change.**
- **`hunt.ts`.** For a verified finding, store the first relevant valid quote as
  `meta.quote = \`${ev.path}:${ev.startLine} ${ev.quote}\``, the same format `applyFunnel` uses for verifier
  evidence. `meta.trigger` is already stored.
- **`applyFunnel`.** Also copy the verifier's `c.trigger` into `meta.trigger`, so the consolidator sees a trigger for
  both sources.
- **`consolidate.ts` `describe`.**
  - Add `trigger: …` (≤200 characters) when `meta.trigger` is set.
  - Print `verify confirmed (quoted evidence checked against the code)` for any confirmed finding, whatever its
    source.
- **`consolidate.ts` INSTRUCTIONS.** Add: "The independent reviewer's findings (source ai:hunt) that are verify
  confirmed carry evidence quotes the harness checked against the code, exactly like OCR claims the verifier
  confirmed. Weigh them the same way. Don't send one to the summary only because a single reviewer found it."
- **`HUNT_CAP_PER_AREA`.** Count confirmed and unverified hunter findings separately: up to 16 confirmed and 8
  unverified per area. Today it is 8 in total, with confirmed findings first.

**Risk.**
- A small sample (10 rows in run 2). The pilot should watch the dismiss rate of hunter inline comments.
- More consolidator input: one extra trigger line per finding.

**Verify.** A scratch `applyFunnel` with 20 confirmed and 10 unverified hunter findings in one area keeps 16 + 8. A
scratch copy of `consolidate.ts` under `~/` that exports `describe` prints the `evidence:` and `trigger:` lines for a
hunter finding (nothing extra is exported in the repo).

---

## 11. `exclude` as the way to mark vendored or reference code

**Audit of every reviewer path**, on main @ 93b4104:

| path | honours `exclude`? | how |
|---|---|---|
| OCR (funnel) | **partly** | `--exclude` joined with `,` (`ocr-review.ts:167`); brace globs break (see Facts) |
| OCR plan (legacy) | **partly** | same bug (`ocr.ts:37`) |
| hunter | yes | areas are planned with `exclude` (`pipeline.ts:157-161`); findings outside the area paths are dropped (`hunt.ts:257`) |
| verifier | yes, indirectly | claims come from OCR, checks and advisory scanners, which are each filtered; OCR output itself isn't filtered (see below) |
| consolidator | yes, indirectly | pool = OCR + checks + design + non-security scanners, each filtered |
| focused checks | yes | `review.ts:428,435` |
| design | yes | `task.ts:289` |
| scanners | opengrep, osv, zizmor and actionlint: yes, via filtered `changedPaths` (`pipeline.ts:194`); betterleaks: no, it scans the commit range |

**Change.**
- **`src/config/repo-config.ts`: new `expandBraces(glob): string[]`.** It expands `{a,b}` into separate globs,
  recursively for several brace groups. It doesn't handle nesting, the same as `globToRegExp`.
  - `ocr-review.ts` and `ocr.ts` pass `exclude.flatMap(expandBraces)` to OCR.
  - A glob still containing a `,` after expansion (a literal comma in a filename) can't be expressed on OCR's
    command line. It is skipped for OCR, and the post-filter below covers it.
- **Post-filter in `ocrStage`** (`funnel.ts:42-75`): drop findings where `matchesAny(f.path, exclude)`. Apply it to
  both the memo and the fresh result, filtering after the memo read so stored results stay raw. This guards against
  OCR commenting on a file it was told to skip.
- **betterleaks stays unfiltered**, on purpose. A secret committed in vendored or reference code is still leaked, and
  `exclude` must not become a way around the secret gate. Documented.
- **Docs.** In `docs/setup.md`, the config block comment becomes:
  `exclude: ["vendor/**", "**/generated/**"]   # never reviewed or reported on (vendored, generated, reference-only code); reviewers can still read it for context`.
  Then a short paragraph:
  - matching: globs are matched against repo-root-relative paths. `*` doesn't cross `/`, `**` does, `?` matches one
    character, and `{a,b}` gives alternatives. `*.py` matches only at the root, so use `**/*.py`.
  - what is excluded: excluded files get no AI review (OCR, hunter, design), no focused checks, and no opengrep, osv,
    zizmor or actionlint scanning;
  - what is not: secrets scanning (betterleaks) still covers them;
  - the use case: this is the way to mark vendored, third-party or reference-only code so it doesn't produce
    findings.
  - A one-line pointer in `docs/scanners.md` about betterleaks and `exclude`.
- **This repo.** It has no `.bumblebee/config.yml`. I don't add one: the spec says no new config key, and adding repo
  config is outside "docs only". Noted for the user: listing `src/checks/design/jev.py` there would remove the
  vendored-jev noise class.
- The optional exclude hint for the verifier and hunter is in item 4.

**Risk.**
- Brace expansion grows the OCR argument list (fine, it is bounded by the config).
- The post-filter only removes findings on paths the team excluded.

**Verify.**
- Scratch: run `expandBraces` over `{a/**,b/**}`, `src/{x,y}/*.{ts,tsx}` and a no-brace glob.
- Re-run the `ocr delegate preview` scratch-repo check (no model) with the expanded list: `a/**` and `b/**` both
  excluded.
- Scratch `ocrStage`-like filter on fake findings.

---

## 12. Never truncate mid-row

**Files.** `src/review/render.ts`: `renderSummary` (replacing lines 274-281) and `renderCheck`.

**Change.**
- **The fixed parts are built first:** header, gate, warnings, count line, scanner table, telemetry and footer. Each
  is bounded: the gate shows only incomplete-scanner reasons, config errors are capped at 10, and the telemetry list
  of skipped files is capped at 50 with "+N more".
- **The lists are then filled, in priority order, against `MAX_SUMMARY − fixed − 500`:**
  1. Fix before merge (≤50 rows);
  2. Worth a look (≤25 rows);
  3. Design (one block of up to 20k from `composeDesign`, already cut at whole findings; if it doesn't fit in what
     is left, the PR shows "Design findings are in the check run" and the block goes there);
  4. Fixed since last review (≤20);
  5. Possibly fixed (≤20).
- **A list takes rows while they fit.** The first row that doesn't fit, and every row after it, goes to the check run,
  and the list ends with `- …+N more in the check run`. Rows are single lines, so a cut is always at a row boundary.
- **Display order is independent of fill order.** "Render lists last" is replaced by "budget lists last". So Fix
  before merge can still lead, as item 1 requires, while nothing is ever sliced.
- **Redaction** is applied per row and per block before measuring. The final whole-body `redactSecrets` stays as a
  backstop. `MAX_SUMMARY` stays at 60 000, under GitHub's 65 536, which leaves headroom for redaction length changes.
- **The return value is `{ summary, checkText }`** (renamed from `overflow`). `checkText` always carries the
  check-run-only sections:
  - the Fix before merge overflow;
  - Worth a look: the rest;
  - Minor and unverified;
  - Not checked by the verifier;
  - Refuted;
  - the Design overflow;
  - the Fixed and Possibly fixed overflow.
- **`renderCheck`** keeps its line-boundary `cap()` for the check run's 65 535 limit. Every row is one line, so that
  cut is also at a row boundary.
- **Any "+N more in the check run" note** that the check text itself then cuts is reported by `cap()` as "…N more
  line(s) omitted (output limit)". That is the last resort and is unchanged.

**Risk.** The new budget code is the part most likely to have off-by-one bugs, so it gets the most scratch checks.

**Verify.** A scratch script with 400 open entries, 300 funnel rows, a 20k design block and 100 fixed entries checks:
- summary length ≤ 60 000;
- every list ends in a full row followed by a "+N more" line;
- no truncated line (each line of the summary is a line of the "full" render);
- the check text holds exactly the rows the summary left out.

Then a small input, with everything shown and no "+N more".

**Disagreement.** "Render lists last" literally conflicts with "lead with Fix before merge". I meet both goals with
a budgeted fill instead of physical order (above).

---

## Decisions taken (and why)

- **"Worth a look" stays collapsed**, so the expanded Fix before merge list remains the first-screen content.
- **Unverified hunter rows stay in the PR**, as the user approved ("and hunter rows"). The audit measured 2 of 5 as
  real.
- **Unverified OCR rows never reach the PR, even when the verifier failed.** The warning points to the check run.
  Rows without a verifier title are labelled as the reviewer's words (item 9).
- **betterleaks ignores `exclude`.** Secrets in vendored code are still leaks, and the gate must not be bypassable
  through config.
- **One thread per finding everywhere, legacy included.** That matches the user's rule (group only by consolidator
  merge), and legacy is off by default.
- **No `.bumblebee/config.yml` for this repo.** It is out of scope. It is suggested to the user instead.
- **Area renaming (audit #5) is not done.** It is outside the adjusted item 5.

## Ordered checklist (phase 2)

Each step ends with `npx tsc --noEmit` and `npx biome check src` clean, then a scratch check under
`~/bb-r3-product-scratch/`, then a commit. I ran no model calls.

1. [ ] **Item 4**: `evidence.ts` FACTS_GUIDE and TABLE, plus the `verify.ts` reach pointer. Commit.
2. [ ] **Item 9**: the verifier title rule and `unanswered` flag, plus `applyFunnel` titles for unverified claims.
   Commit.
3. [ ] **Item 10**: hunter `meta.quote`, the trigger in meta, consolidator `describe` and INSTRUCTIONS, and the
   split hunt cap. Commit.
4. [ ] **Item 11**: `expandBraces`, the OCR exclude expansion (funnel and legacy), the `ocrStage` post-filter, the
   optional exclude hint for the verifier and hunter, and the docs (`setup.md`, `scanners.md`). Then the
   `ocr delegate preview` scratch check. Commit.
5. [ ] **Item 6**: `suggestion.ts` `fitSuggestion`, the prompt rules (verifier and hunter), `renderComment(original)`
   with the plain-block fallback, and the blob reads in publish. Scratch check against A3, A7, A19 and A20. Commit.
6. [ ] **Item 8**: one group per finding in `aggregate`, and `renderComment` without the footnote. Scratch
   `aggregate` check. Commit.
7. [ ] **Items 2 + 3**: `FunnelRow` tiers in `funnelSummary`, `meta.refutedAt`, the refuted reasons in words, and
   the `groupedRows` helper. Commit together with step 8 if the types don't split cleanly.
8. [ ] **Items 1 + 7 + 12**: restructure `renderSummary` (gate line, count line, Fix before merge from the ledger,
   warnings, folded telemetry, scanner roles, budgeted list fill, and `checkText`), `renderCheck` roles, and the
   `SummaryInput.pr` plumbing in `review.ts`. Full scratch render, large and small. Commit.
9. [ ] **Item 5**: the one-line `<details>` rendering in `composeDesign.build`. Scratch `composeDesign` check.
   Commit.
10. [ ] Update `HANDOFF.md` with one short "Round 3 product changes" note: new summary layout, check-run tiers, and
    `exclude` docs. Final `tsc` and `biome`. Report with `worker_done`.

## Implementation notes (phase 2)

Decisions confirmed by the user: Worth a look stays collapsed; unverified OCR never reaches the PR (a warning points
to the check run when the verifier failed); area renaming is done after all (see below).

Deviations from the plan:
- **Area names (#5, added).** `planAreas` gives areas that share a name (one big directory split in several) a
  readable unique name: the shared name plus its two biggest subdirectories or files, e.g. `src (review, agents)`;
  `#n` only if that still collides.
- **Suggestion fragment check.** A trailing line comment is ignored when reading the range's last character, and a
  range ending in `;` also accepts a replacement ending in `}` (a block statement). Without these, A7 slipped through
  (its line ends in a comment) and a correct `if (x) { … }` rewrite was rejected.
- **`SummaryInput`** lost `summaryOnly` and `hidden`: Fix before merge comes from the ledger, and "below threshold"
  is no longer shown.
- **`excludeHint`** lives in `agents/prompts.ts` (shared by the verifier and hunter).
- **Check run order.** Fix-before-merge overflow, Worth-a-look overflow, minor, not checked, refuted, design and
  fixed overflow. With hundreds of inline findings the check run's own 60k line cap can drop the later sections
  ("…N more line(s) omitted"); that is the documented last resort.
