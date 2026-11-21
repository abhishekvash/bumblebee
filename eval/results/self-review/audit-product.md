# Product and quality audit of Bumblebee's review output (run 2 self-review)

Audited 2026-11-21 against `main` at `7a9aa7d`. Read-only: this file is the only change.

Note on the baseline: `5a32af3` (named in the brief and the backlog) is the head of the snapshot repo that run 2
reviewed, not a Bumblebee commit, so `git log 5a32af3..HEAD` doesn't resolve. The fixes since run 2 are
`git log ef7997a..HEAD` (`ef7997a` added the run 2 report; the fix commits start at `390cadb`). Every `fix` and
`fixed` verdict below was checked against the current code, not against the item's text.

## 1. Executive summary

The inline comments are the product's strongest part. 21 of the 24 were real defects, and all 21 were fixed. The
other 3 were artefacts of a snapshot that left out files (the reviewer was right about the tree it was given). That
is about 88% precision in practice and 100% against the input. The weak part is everything else. The sticky summary
showed 234 "Worth a look" rows, 16 refuted rows, a 20 000-character design section and a 198-finding fallow count.
Only about a third of the "Worth a look" rows were worth a developer's time (77 of 234: 61 since fixed plus 16 still
to fix). The value is concentrated in confirmed-medium findings (57% actionable). Confirmed-low rows were 10%
actionable, unverified OCR rows 3%, linter rows 0% and refuted rows 0%. Even so, the list is flat and unsorted, has
no severity icons, and mixes all of these together. A developer can't find the 63 actionable mediums among 234 rows.
The design section was cut mid-heading, and the summary's headline says "Gate: ✅ success" above 17 high findings.
The biggest wins are presentation and policy, not detection:
1. Lead the summary with a "fix before merge" list.
2. Show confirmed mediums only (sorted and grouped), and push lows, unverified, refuted and linter rows to the check
   run.
3. Make the verifier rate unreachable, legacy and dev-tool code as unusual reach, and rate performance-only issues
   low.
4. Collapse and cap the design section.
5. Stop publishing broken one-click suggestions: 3 of 4 couldn't be applied.

Backlog verdicts (368 items): **17 fix**, **117 fixed**, **153 real-minor**, **68 noise**, **13 dup**.

## 2. Product findings and patterns

### 2.1 Signal vs noise

"Actionable" means `fixed` (the maintainers judged it worth fixing and fixed it) or `fix` (still open and worth
fixing).

**By placement**

| placement | shown | actionable | real-minor | noise | notes |
|---|---|---|---|---|---|
| Inline comments (A) | 24 | 21 (88%) | 0 | 3 | the 3 noise items are snapshot artefacts (A1, A2, A15) |
| "Worth a look" (B) | 234 | 77 (33%) | 121 (52%) | 35 (15%) | plus 1 dup |
| "Refuted by Opus" (C) | 16 | 0 | 1 | 15 | 15 of 16 refutations are correct; C11 is a policy question |
| Design section (D) | 16 | 0 | 13 | 1 | valid refactor ideas, none needed for merge; D16 truncated to nothing |
| Linter table | ruff 9, hadolint 11, fallow 198 | 0 | hadolint style | ruff 9/9, fallow 198/198 | ruff hit only vendored jev.py |

**"Worth a look" by source and verifier status**

| source / status | rows | actionable | real-minor | noise |
|---|---|---|---|---|
| OCR (Sol), confirmed medium | 110 | **63 (57%)** | 41 | 6 |
| OCR (Sol), confirmed low | 80 | 8 (10%) | 65 | 7 |
| OCR (Sol), unverified | 29 | 1 (3%) | 9 | 18 (62%) |
| Opus hunter, confirmed | 5 | 3 (60%) | 2 | 0 |
| Opus hunter, unverified | 5 | 2 (40%) | 3 | 0 |
| fallow / ruff / hadolint | 5 | 0 | 1 | 4 |

What this means:
- **OCR + verifier** produce the volume. At confirmed-medium the signal is good enough to show. Below that it isn't.
- **The Opus hunter** had the best hit rate in the summary (5 of 10 actionable, including the unverified B226 and
  B229), but it posted nothing inline on its own. All 24 inline comments came from OCR, 4 of them corroborated by
  the hunter. Its 15 unique findings all ended up in the summary or under the per-area cap.
- **Linters** contributed nothing actionable. ruff's security rules fired only on `src/checks/design/jev.py` paths
  that Bumblebee never calls: 8 refuted (C1–C8) and 1 unverified (B1). fallow's 198 complexity and duplication
  findings were merged into 3 rows (B3–B5), and those rows were noise. They still inflated "572 open" (G4).
- **The refuted list** is accurate: the verifier wrongly refuted nothing. But it is 16 rows of zero value to the PR
  author.
- **Design review** gives sound observations. D7 is the best: it names the duplicated subagent lifecycle that
  causes the open bug B33. None of them is a merge blocker, and the section is long, uncollapsed prose.

### 2.2 Patterns of noise

Counted over B, C and D noise and real-minor rows. Some rows fit more than one pattern.

| pattern | count | examples | source |
|---|---|---|---|
| Code the product never runs (vendored jev.py search/ck/jgrep paths) | 7 B + 8 C + 1 inline | B1, B97, B103, B105, B113, B132, B133, C1–C8, A16 (inline, 🟠 security) | OCR, ruff |
| Off-by-default or legacy paths (lead pass, legacy pipeline, atlas history, maxInline) | ~11 | B48, B60, B72, B88, B89, B193, B205, B206, B225, B228 | OCR, hunter |
| Dev-only CLI (dry run, login) edge cases | ~8 (plus 2 inline rated high) | B15, B16, B17, B25, B26, B40; inline A3, A17 | OCR |
| Performance-only nits rated medium | ~12 | B11 (Dockerfile layer, "medium"), B78, B94, B108–B110, B153, B172, B186, B216, B223 | OCR |
| Dead code and stale comments | ~11 | B36, B59, B89, B128–B131, B144, B145, B178, B218 | OCR |
| Defensive validation of trusted tool output (OCR JSON, ast-grep, own files) | ~8 | B55, B92, B157, B187, B199, B202, B203, B209 | OCR |
| Operator misconfiguration | ~6 | B17, B27, B28, B44, B102, B198 | OCR |
| Unverified claims whose title is a bare first sentence with no defect named | 29 | B10 "This only excludes the context-root `node_modules`.", B195, B207, B208 | OCR (title from `ocr-review.ts:257`) |
| Style or taste | 2 | B22 nested ternaries, B154 `!= null` | OCR |
| Linter metrics, not defects | 3 + 198 | B3, B4, B5 ("duplication") | fallow |
| Already-refuted claims shown anyway | 16 | C1–C16 | ruff + OCR, shown by render.ts |
| Design refactors with no merge urgency | 13 | D1–D15 | design |

Root causes:
- The verifier can only answer confirmed, refuted or unverified, and its prompt says
  *"Narrow, unlikely, low-impact, small or pre-existing are NOT refutations"* (`src/agents/verify.ts:97`). So every
  true-but-trivial claim is "confirmed": 255 of 311 (82%).
- `TABLE` in `src/agents/evidence.ts:28-34` maps `degraded × specific` to **medium**, so a slow path that needs a
  specific input lands at the same level as a broken feature that needs one.
- Nothing asks the verifier whether the code is reachable from the product: who calls it, whether it's behind a
  default-off flag, whether it's a dev tool.
- The consolidator "can't delete anything" (`src/agents/consolidate.ts:8`), so everything it doesn't merge stays
  visible somewhere.

### 2.3 Patterns of misplacement and severity calibration

**Inline items that are over-rated, or that shouldn't be inline:**
- A16 (🟠, `ocr.security`) is on `jev.py`'s `run_search`, which Bumblebee never invokes.
- A3, A15 and A17 (🟠) are dev-CLI and dev-script problems rated high. They are real, but `broken × normal` treated
  the operator's dry-run CLI as a user path.
- A1, A2 and A15 are snapshot artefacts. They can't recur on a real PR, so they aren't a product problem.

**Inline items that are under-rated:**
- A19 (🟡) is a blocking check silently dropped from the gate, so the gate can pass without a required rule running.
  That's a gate bypass and belongs at high.
- A20 (🟡) is a stall of a whole phase with free slots.

**Distinct defects reduced to a one-line footnote.** "Also in this hunk (1): - L677: …" appeared on 6 inline
comments (A6, A8, A9, A18, A19, A21). Each footnote is a *different* defect that shares the origin, rule and hunk
with the first (`src/review/aggregate.ts:220-224` groups non-deterministic findings by origin|rule|path|hunk). The
second finding gets a title and no explanation. A21's footnote, "lastReviewedSha advances even when the AI review
failed", was a real correctness bug and was fixed later (c3b1879).

**Buried in "Worth a look" but deserving inline.** Of the 110 confirmed mediums, 55 were fixed in the next round,
almost all "security, gate, durability, publishing" (HANDOFF), and 8 are still open. Examples that warranted an
inline comment:
- B65: one transient error fails a whole verifier chunk or hunter area with the misleading message "no providers
  configured".
- B229: a blocking opengrep rule that can fail the gate on `regex.exec` with a template literal.
- B33: design and reply calls skip spend and cooldown accounting.
- B141: a review that fails before its check existed publishes no failing check.
- B138: fan-outs don't drain sibling workers.
- B23: a listing failure skips worktree prune and OSV refresh.

The inline set itself was well chosen. The cut-off sat a little high, and the rest had nowhere useful to go.

**Severity labels in the summary don't mean much.** 47 of 110 "medium" rows were real-minor or noise: B11 (an extra
apt layer), B78 (memory duplication), B109 (duplicate builds). "medium" mixes perf nits with gate bugs, and the
summary doesn't even show an icon for it.

### 2.4 Presentation

What a developer sees, top to bottom (`src/review/render.ts:143-273`):
1. **"Gate: ✅ success"** above 24 comments, 17 of them high. The gate covers only blocking scanners, but nothing
   says so. A developer reads this as "the bot approves".
2. **Security scanners table.** Fine. Advisory linters (ruff, hadolint, fallow 198) appear under a "Security
   scanners" heading.
3. **"AI review" block of pipeline telemetry.** Reviewer counts, the 8 areas with line counts (four of them named
   just `src`), "Opus checked 311 claim(s)…", "266 duplicate finding(s) merged". This is operator data. It pushes
   the content down.
4. **"Worth a look (234)".** Collapsed, which helps, but once opened it's a flat list:
   - in input order, not by severity or file (the first rows are a ruff S603, a hadolint bundle and fallow
     "duplication");
   - no severity icon and no one-line reason;
   - verdict text such as "confirmed, low" or "reported, low";
   - truncated first-sentence titles for unverified claims.

   Nobody will read 234 rows. In practice a developer reads the first 5–10, and those are linter noise.
5. **"Refuted by Opus (16)".** Each row ends in a raw code fragment cut at 160 characters (C7 ends in "timeout=Non"),
   which is noise twice over.
6. **Design.** Expanded, about 20 000 characters of What/Evidence/Why/Principle/Deeper-shape/Cost prose in 3 areas.
   It was hard-sliced at 20 000 characters (`src/checks/design/task.ts:496`), so the last finding renders as
   "### [reuse] src/review/pipeline.t". The per-area cap of 7 (`task.ts:226`) allows up to 56 findings on an 8-area
   PR.
7. **"Findings: 30 new inline comment(s) this run · 572 open · 542 below threshold".**
   - "30" counts fingerprints, not the 24 comments posted (6 comments carry a second finding).
   - "572 open" includes 198 fallow metrics and every hidden finding.
   - "542 below threshold" means nothing to a PR author.

What should change:
- **Hide**: the refuted list (keep the count and move the rows to the check run) and the pipeline telemetry (put it
  in `<details>`).
- **Cap**: "Worth a look" at about 25 rows of confirmed medium, sorted by severity, then path, with
  "+N more in the check run".
- **Collapse**: the design section into one-line rows with details folded, capped at 5–7 across all areas.
- **Group**: summary rows by file or area, since a reader fixes one file at a time.
- **Drop from the PR**: unverified OCR rows and fallow metrics.

### 2.5 Wording

**Good examples:**
- A3 `review --json` crashes: BB_LOG_LEVEL=silent fails config validation. The title names the symptom and the
  cause, the body is 3 sentences, and the suggestion is a correct one-liner.
- A10, A14 and A20: the bodies give a concrete trigger ("cap 2, two calls in flight, five queued…") and a fix.
- Confirmed B titles are generally good: B65 "Transient errors never retry the same provider", B171 "`_pb2.py`
  generated-file pattern requires a dot that never appears". These are the verifier's rewrites (≤12 words, names
  the defect).

**Bad examples:**
- **Unverified OCR titles** are the reviewer's first sentence (`ocr-review.ts:257`), not a title. B10 "This only
  excludes the context-root `node_modules`.", B195 "The durable review checkpoints these results immediately.",
  B207 "This positional ID becomes the durable subagent memo key and request ID.", B208 "This accepts an incomplete
  plan." None of them says what's wrong. B154 is an instruction ("Use strict checks for both `null` and
  `undefined`…") rather than a defect.
- **Linter rows**: B4 and B5 are just "duplication", and B3 is a metric bundle.
- **Refuted rows** show `not_a_defect: <truncated code>` instead of a reason in words.
- **One-click suggestions**: 3 of 4 couldn't be applied.
  - A19's suggestion block is English prose ("Replace the `continue` with…"); applying it would replace code with a
    sentence.
  - A20's has a `...` placeholder.
  - A7's is a bare regex with no trailing comma.
  - Only A3's applies cleanly. `renderComment` (`render.ts:84-87`) checks only the range and fences, not that the
    text is code.
- **Design findings** are well structured but long: 6 labelled paragraphs, a code sketch and a principle citation
  for each. For a PR author, "What" plus "Deeper shape" in one line would do.

### 2.6 What's missing
- **A "fix before merge" list at the top of the summary**: the inline findings (and blocking ones) with severity,
  title and a link to the comment. Today the summary never lists the inline findings. It only counts them.
- **An honest gate line**: "Merge gate: no blocking scanner findings. AI findings below are advisory."
- **Grouping by theme or file**, for example "durability on restart (5)" or "dry-run CLI (6)". The consolidator
  already merges by root cause and could also emit a theme label.
- **Severity icons and a one-line reason** on every summary row, and links to `path:line`.
- **A short overall verdict** (2–3 sentences) from the consolidator: what the PR does well, the top risks, and
  whether it is safe to merge.
- **Reachability context** for reviewers: which files are vendored, dev-only or legacy (repo config or inferred),
  so that unreachable code isn't rated as a user path.

## 3. Ranked product recommendations

Ranked by the share of noise removed or signal surfaced per unit of effort.

**1. Restructure the sticky summary around "fix before merge"** (`src/review/render.ts` `renderSummary`,
`src/review/aggregate.ts` output, `src/durable/tasks/review.ts` publish).
- *Problem.* The summary lists 234 rows and never the 24 inline findings. The headline gate reads as approval. The
  pipeline telemetry and the 572/542 counts are noise.
- *Change.*
  - Top section: "Fix before merge (N)", with each inline or blocking finding as icon, title, `path:line` and a
    link to its comment.
  - Gate line rewritten to say it covers blocking scanners only.
  - Telemetry (areas, claims, merges, cost) moved into a collapsed "How this review ran".
  - Count line becomes "24 comments · 63 worth a look · N minor (in the check run)".
- *Effect.* A developer reads one screen and knows what to do.
- *Risk.* None for recall; it is layout only.

**2. Tier the "Worth a look" list and cap it** (`src/review/funnel.ts` `funnelSummary`, `render.ts`).
- *Problem.* 234 rows, unsorted. Confirmed medium is 57% actionable, confirmed low 10%, unverified OCR 3% (62%
  noise), linter rows 0%.
- *Change.*
  - The summary shows only confirmed medium and above (plus hunter rows), sorted by severity then path, grouped by
    file, with an icon, capped at about 25 and "+N more in the check run".
  - Confirmed-low, unverified OCR and linter rows go to the Check Run text only (`renderCheck` already carries
    overflow).
  - Unverified *hunter* rows stay: 2 of 5 were real fixes.
- *Effect.* 234 rows become about 110 eligible and 25 shown. Of the 77 actionable rows, about 66 stay visible
  (63 medium plus the hunter rows); the ~8 actionable lows move to the check run.
- *Risk.* Losing ~8 actionable lows from the PR view. They stay one click away.

**3. Hide the refuted list from the PR** (`render.ts:207-216`).
- *Problem.* 16 rows, 0 actionable, 15 correctly refuted. The raw code-quote notes cost reading time.
- *Change.* Keep "16 refuted with quotes" in the telemetry. Move the rows to the check run, with the refutation
  reason in words rather than the raw quote.
- *Effect.* 16 fewer rows.
- *Risk.* A wrongly refuted finding is less visible. Run 2 had 0, and PR #38's eval had 0.

**4. Teach the verifier reach and worth, and recalibrate the severity table** (`src/agents/verify.ts` INSTRUCTIONS,
`src/agents/evidence.ts` FACTS_GUIDE and TABLE).
- *Problem.*
  - 47 of 110 mediums were real-minor or noise, 82% of claims were "confirmed", and A16, A3, A15 and A17 were rated
    high.
  - The patterns: unreachable or vendored code (16 items), off-by-default or legacy paths (~11), dev CLI (~8), perf
    nits rated medium (~12).
- *Change.*
  - FACTS_GUIDE: "reach = unusual when the code is not called from the product's default configuration (vendored,
    unused, legacy pipeline, off-by-default flag, dev-only CLI); grep the callers before choosing reach."
  - TABLE: `degraded.specific` goes from medium to low.
  - Add a gate rule: an impact that lets the merge gate pass without its check is `security`.
- *Effect.* The medium bucket shrinks by roughly 30–40 rows. A19 and A20-style gate and stall bugs move up.
- *Risk.* A real perf issue on a hot path could drop to low. Reach `normal` still keeps it at medium.

**5. Collapse and cap the design section** (`src/checks/design/task.ts:226,468-497`, `render.ts:226-232`).
- *Problem.* 16 long findings, none merge-relevant, cut mid-heading at 20 000 characters (D16), with up to 7 per
  area.
- *Change.*
  - Cap at 7 across all areas, keeping the best by the consolidator's rank or cost.
  - Render each as one line (`[lens] title · path:line · cost`) with the full markdown in `<details>`.
  - Never slice markdown mid-finding: drop whole findings instead.
  - Give areas unique names (not "src" ×4).
- *Effect.* The design section drops from about 20k characters to about 1.5k visible.
- *Risk.* None.

**6. Stop publishing broken one-click suggestions** (`src/agents/verify.ts` prompt, `src/review/render.ts:84-87`).
- *Problem.* 3 of 4 suggestions in run 2 couldn't be applied: prose (A19), a `...` placeholder (A20), a fragment
  (A7).
- *Change.*
  - Prompt: "a suggestion is the complete replacement text for exactly lines start..end: valid code, no
    placeholders, no prose".
  - Harness: don't offer a suggestion that contains `...` or `…` as a placeholder, that has no code punctuation,
    or whose line count differs from the range by more than about 3×. Show it as a plain code block instead.
- *Effect.* No broken "Commit suggestion" buttons.
- *Risk.* Fewer one-click fixes. A bad one costs more trust than a missing one.

**7. Keep linter metrics out of the review** (`src/durable/tasks/review.ts:458-465,521-528`,
`src/scanners/advisory.ts`, `src/scanners/policy.ts`).
- *Problem.* fallow's 198 findings produced 0 actionable rows and inflated "572 open". ruff security rules went
  0 of 9, all on vendored code, and cost verifier claims (8 refutations).
- *Change.*
  - fallow findings don't enter the consolidator or the ledger; render a per-file count in the scanner table.
  - Don't send ruff S603, S607, S310 or S110 to the verifier when the argv is a list literal, or drop those codes
    by default.
  - Label the table "Scanners" with an advisory/blocking column.
- *Effect.* Cleaner counts and fewer verifier tokens.
- *Risk.* fallow duplication can occasionally be useful; keep it reachable through the check run.

**8. Give every distinct finding its own explanation** (`src/review/aggregate.ts:220-224`, `render.ts:88-90`).
- *Problem.* 6 inline comments carried a second, *different* defect as a title-only footnote. A21's footnote was a
  real bug.
- *Change.*
  - Group into one thread only when the consolidator merged the findings (same root cause).
  - Otherwise post separate comments, or include each member's body under its own sub-heading.
- *Effect.* Secondary defects get read.
- *Risk.* Slightly more comments (6 in run 2).

**9. Retitle or drop unverified OCR claims** (`src/review/ocr-review.ts:257`, `src/agents/verify.ts`).
- *Problem.* 29 rows titled with OCR's first sentence ("This accepts an incomplete plan."). 62% noise, 3% actionable.
- *Change.*
  - With recommendation 2 they leave the PR view anyway.
  - Also ask the verifier for a title on unverified claims, or build titles from OCR's own `title` field if OCR has
    one.
- *Effect.* Readable rows wherever they appear.
- *Risk.* None.

**10. Give the hunter a voice inline** (`src/agents/consolidate.ts` INSTRUCTIONS, `src/review/funnel.ts:211-224`).
- *Problem.* The hunter's summary rows were 50% actionable, the best of any source, yet none of its 15 unique
  findings went inline. B229 (a blocking-rule false positive) and B226 (reviewing upstream code after a merge) sat
  in "Worth a look".
- *Change.* Tell the consolidator that hunter findings with checked evidence are as strong as verified OCR. Raise
  `HUNT_CAP_PER_AREA` only for confirmed findings.
- *Effect.* Surfaces cross-file bugs that OCR misses.
- *Risk.* Small sample (10 rows). Watch the dismiss rate in the pilot.

**11. Add a reachability hint from repo config** (`src/config/repo-config.ts`, reviewer prompts).
- *Problem.* 16 findings on vendored or unused code, including an inline 🟠 (A16).
- *Change.* Add a `vendored:` or `context:` glob list (or reuse `exclude` with a "context only" mode) that tells
  reviewers the files are reference code. For this repo, list `src/checks/design/jev.py` beyond the 3 subcommands
  Bumblebee calls, or exclude it.
- *Effect.* Removes a whole class of noise.
- *Risk.* Misconfiguration hides real code. The default is empty.

**12. Make sure capping and truncation never cut content mid-row** (`render.ts:272-281`, `task.ts:496`).
- *Problem.* D16 was truncated mid-word, and the 60k summary cap can cut a list in the middle.
- *Change.* Render lists last, and cut at row boundaries with "+N more in the check run".
- *Risk.* None.

## 4. Validated fix list (for the fixing agent)

Only the `fix` verdicts. Each was confirmed in the current code (`main` @ `7a9aa7d`). Line numbers are current.

### deploy / server
- **B13** `src/server.ts:264` (and `deploy/Caddyfile:18-20`).
  - Problem: Node's HTTP server keeps the default 5 s `keepAliveTimeout`, and Caddy's `reverse_proxy` keeps idle
    upstream connections much longer. Caddy can reuse a socket Node just closed and return 502 to GitHub. Missed
    comment webhooks (commands, replies) are never reconciled; only PR state is.
  - Fix: after `serve(...)`, set `server.keepAliveTimeout = 75_000` and `server.headersTimeout = 76_000` on the
    returned server, or set a shorter upstream keepalive in the Caddyfile (`transport http { keepalive 4s }`).

### config
- **B38** `src/config/env.ts:23-26`.
  - Problem: the kill switch `BB_PAUSED` pauses only on exactly `"1"` or `"true"`. `TRUE`, `yes` or `on` silently
    leave it off.
  - Fix: normalise with `v?.trim().toLowerCase()`, accept `1/true/yes/on`, and reject any other non-empty value
    with a zod error instead of treating it as false.
- **B29** `src/config/repo-config.ts:23-26`.
  - Problem: `models.review` (`deep|fast`) is accepted and documented by the schema, but nothing reads it, so a
    repo setting it gets no effect and no warning.
  - Fix: remove the option from the schema and add a config error ("models.review is not supported") when it is
    present, or wire it to the review tier.

### agents (verifier, hunter, subagents)
- **B65** `src/agents/subagent.ts:106` and `:204-210`.
  - Problem: every attempt adds its provider to `tried`. A `transient` failure (5xx, ECONNRESET, timeout) then
    `continue`s, and with a single-provider chain `admission.pick` skips the excluded provider and returns
    `unavailable: "no providers configured"` with no `retryAt`. One network blip fails a whole verifier chunk or
    hunter area with a misleading message.
  - Fix: for `kind === "transient"` (and `ProviderCooling`), remove the provider from `tried` (or don't add it)
    and back off briefly (e.g. 2 s × attempt) before retrying, within the existing 4-attempt bound.
- **B51** `src/agents/verify.ts:270-296`.
  - Problem: when the retry runs and *loses*, the original attempt's usage is added at line 275 and again at
    line 295 (`r` is still the original), so verifier tokens and USD are over-reported.
  - Fix: move the `out.tokens/usd += r.usage` at 275-276 into the `if (better)` branch, so each attempt is counted
    exactly once.
- **B71** `src/agents/hunt.ts:102` (prompt) and `:209-217` (input).
  - Problem: the hunter is told to check "every behaviour the PR description and commit messages claim", but its
    input contains only the title, body, file list and diff. It never sees commit messages.
  - Fix: add `untrusted("commits", <git log --format=%s%n%b deltaFrom..headSha, bounded to ~4 000 chars>)` to the
    input, or drop "and commit messages" from the prompt.
- **B227** `src/agents/prompts.ts:38-41`.
  - Problem: `untrusted()` replaces any spelling of a closing tag with `"</ untrusted>"`, but that text matches the
    same `/<\s*\/\s*untrusted\s*>/i` pattern the code treats as a closing tag. The "neutralised" form is still a
    variant closing tag.
  - Fix: replace with a form that can't parse as a tag, e.g. `"&lt;/untrusted&gt;"` or `"</untrusted​>"`.
    Add a test asserting that the output contains exactly one match of the regex (the real closer).

### review pipeline
- **B226** `src/review/pipeline.ts:104-117`.
  - Problem: the incremental review diffs `lastReviewedSha..headSha`. When the author merges the base branch into
    the PR, that range contains upstream commits. OCR (`from/to` in `funnel.ts:46-50`) reviews code the author
    didn't write, and upstream-only paths are put into `revertedPaths`.
  - Fix: if `git rev-list --merges lastReviewedSha..headSha` is non-empty, or the delta contains paths outside
    `changedPaths`, fall back to a full review (`deltaFrom = mergeBase`).
- **B171** `src/review/areas.ts:32`.
  - Problem: in `\.(pb\.go|pb\.ts|_pb2\.py|g\.dart)$` the leading `\.` makes the protobuf Python pattern require
    `._pb2.py`, so `foo_pb2.py` is never skipped as generated. Only files over 200 added lines with a header are
    caught.
  - Fix: move it out of the dotted group, e.g.
    `…|\.(pb\.go|pb\.ts|g\.dart)$|_pb2(_grpc)?\.pyi?$`. Add a test for `api/foo_pb2.py`.

### design check
- **B33** (also covers F56) `src/checks/design/task.ts:425-440` and `src/durable/tasks/reply.ts:244-270`.
  - Problem: both wrap the model call in `admission.with` but never call `admission.report`. API-key spend isn't
    counted against the daily budget, and a 429 or billing error opens no cooldown, unlike `runSubagent`
    (`subagent.ts:158,163`) and the lead (`lead.ts:203-211`).
  - Fix: inside each callback, call `admission.report(model.provider, { ok: true, usd })` on success. In a catch,
    call `admission.report(model.provider, { ok: false, message })` and rethrow, so the classification opens a
    cooldown. Usage comes from the conversation result.
- **B98** (also covers F61) `src/checks/design/task.ts:315-324`.
  - Problem: for a stacked PR with no index yet, `want = p.mergeBase` (a commit on the parent PR's branch) seeds
    `current`. Afterwards the default-branch tip is usually not a descendant of that commit, so
    `isAncestor(current, want)` and `forwardOnly` refuse every refresh. The repo's index stays stuck on a feature
    branch commit.
  - Fix: add `defaultSha` to `Prepared` (`src/review/pipeline.ts`: the default-branch tip already fetched to
    `refs/bb/base/<defaultBranch>` for stacked PRs, else `baseSha`) and use it as `want` for every PR. Never seed
    from a stacked PR's merge base.
- **B101** (also covers D16) `src/checks/design/task.ts:226` and `:468-497`.
  - Problem: the 7-finding cap is per area (`findings.slice(0, 7)` in each area's submit), so an 8-area PR can
    produce 56 design findings. The combined markdown is then hard-sliced with `markdown.slice(0, 20_000)`, which
    cut run 2's last finding mid-word ("### [reuse] src/review/pipeline.t").
  - Fix: after collecting the areas, keep at most 7 findings overall (prefer small cost, then area order) and build
    the markdown from whole findings only. When over budget, drop whole findings and append
    "N more design findings omitted".

### durable / replies
- **B143** `src/durable/tasks/reply.ts:325`.
  - Problem: the learning's source link is always `…/pull/N#discussion_r<commentId>`, which is a broken anchor
    when the ask came from a PR conversation comment.
  - Fix: use `ask.source === "review" ? `#discussion_r${id}` : `#issuecomment-${id}``. `PendingAsk.source`
    exists (`src/durable/docs.ts:39`).

### rules
- **B229** `rules/opengrep/bumblebee-blocking.yml:46-56`.
  - Problem: `bumblebee.blocking.ts.child-process-shell-interpolation` matches `$CP.exec(`…${$X}…`)` with an
    unconstrained receiver, so `regex.exec(`${a}`)` or `db.exec(`…${t}…`)` fails the merge gate as "shell
    injection" (it is HIGH confidence, so it blocks).
  - Fix: constrain the receiver, e.g. a `metavariable-regex` on `$CP` for
    `^(cp|childProcess|child_process|proc)$`, or a `pattern-inside` of a file importing `child_process`. Keep the
    bare `exec(...)` and `execSync(...)` forms only under a `child_process` import. Add a negative test with
    `/x/.exec(`${s}`)`.

### docs
- **B231** `docs/checks.md:10`.
  - Problem: it says `model: deep` is "accepted but not used yet (every LLM check runs on the fast tier)", but
    `src/review/checks.ts:235` routes `deep` to the `main` tier.
  - Fix: document `fast` as the check tier and `deep` as the main review model.
- **B232** (also covers F45 and F49) `docs/scanners.md:10,16`.
  - Problem: the ast-grep row says a failure is "no (check failure is listed)", but a failed *blocking*
    deterministic check now fails the gate (`src/review/checks.ts:123-124`, `computeGate` `failedChecks`). Line 16
    says there is "no CLI subcommand yet" for refresh-osv, but `src/cli.ts:53` has `bumblebee refresh-osv`.
  - Fix: update the row to "blocking checks fail closed (missing rule, tool failure)", and document the
    `refresh-osv` CLI.

### scanners (product policy)
- **G4** `src/durable/tasks/review.ts:458-465` (consolidator pool) and `:521-528` (ledger/aggregate input).
  - Problem: all 198 fallow complexity and duplication findings enter the consolidator and the ledger one by one.
    They produced 0 actionable rows, 3 noise rows in "Worth a look" (B3–B5) and an inflated "572 open".
  - Fix:
    - Filter `scanner === "fallow"` findings out of the consolidator pool and the ledger/aggregate input.
    - Keep their count in the scanner table, and list them (capped) in the Check Run text via `renderCheck`'s
      overflow.
    - Keep zizmor and hadolint as they are.

## 5. Verdict table

| ID | verdict | reason |
|---|---|---|
| A1 | `noise` | Snapshot artefact: the lockfile and vendor/ exist in the repo; right about the tree it was given, wrong about the product. |
| A2 | `noise` | Snapshot artefact: rules/osv-probe exists in the repo. |
| A3 | `fixed` | src/config/env.ts:15 accepts "silent". Good title, correct one-click suggestion. |
| A4 | `fixed` | src/review/pipeline.ts:118-127 reads policy from refs/bb/base/<target tip>. |
| A5 | `fixed` | src/config/repo-config.ts:~130-141 keeps valid fields and fails closed on AI. |
| A6 | `fixed` | src/durable/tasks/reply.ts:102 redacts say(); :138 Object.hasOwn for waive (the "also in this hunk" finding). |
| A7 | `fixed` | src/review/redact.ts:17-18. Its suggestion (a bare regex with no trailing comma) didn't apply. |
| A8 | `fixed` | src/scanners/osv.ts:130-132 --offline --no-resolve. |
| A9 | `fixed` | src/admin/socket.ts:45 acquireInstanceLock (SQLite exclusive lock). |
| A10 | `fixed` | src/github/webhooks.ts:144-166 DRAFT_CHECK_NAME "Bumblebee (draft)". |
| A11 | `fixed` | src/github/learnings.ts:50-58 per-repo serialized proposals. |
| A12 | `fixed` | Dockerfile:135 BB_OCR_HOME=/data/ocr-home. |
| A13 | `fixed` | src/durable/tasks/reply.ts:158 says pages aren't available; pendingMerges no longer queued. |
| A14 | `fixed` | src/agents/subagent.ts:64-73 durable failed-round keys. |
| A15 | `noise` | Snapshot artefact: spikes/ is tracked (git ls-files spikes). |
| A16 | `fixed` | src/checks/design/jev.py:661-662 normalises through inside(). Rated high/security on a jev.py path Bumblebee never calls: overrated. |
| A17 | `fixed` | src/dryrun.ts:91-112 guardState (options plus lock). High on a dev CLI: overrated. |
| A18 | `fixed` | src/server.ts:190 stats current/.bb-refreshed first. |
| A19 | `fixed` | src/config/repo-config.ts:166-176 keeps an invalid check so runChecks fails it. Rated medium for a gate bypass (underrated); its suggestion was English prose. |
| A20 | `fixed` | src/models/admission.ts:204,214 pass the wakeup on. Its suggestion had a "..." placeholder. |
| A21 | `fixed` | src/durable/tasks/review.ts:302-306 checkRunIdFor/checkExternalId shared. The L677 bug got only a one-line footnote. |
| A22 | `fixed` | src/durable/tasks/reply.ts:298-315 the thread resolves only when every member is closed. |
| A23 | `fixed` | src/durable/router.ts:156 and reply.ts:127 use the source endpoint. |
| A24 | `fixed` | src/agents/verify.ts:339-345 an omitted suggestion clears it. |
| B1 | `noise` | ruff S603 on jev.py's ck path, which Bumblebee never calls (task.ts:87,191,303 use only extract/screen/triage-diff). argv list, no shell. |
| B2 | `real-minor` | hadolint style advisories (unpinned apt, pipefail, non-numeric USER). Not worth churn. |
| B3 | `noise` | Aggregated fallow complexity metrics. Not a defect. |
| B4 | `noise` | A bare "duplication" title with no explanation (fallow). reply.ts was rewritten since. |
| B5 | `noise` | Same as B4. |
| B6 | `fixed` | Dockerfile:112-135 tools run as bbtool via bb-runas. |
| B7 | `real-minor` | Bounded by Caddy request_body max_size and read_body 30s (deploy/Caddyfile:5,19). Memory risk is theoretical. |
| B8 | `real-minor` | A nested .env or sqlite file inside the build context is unlikely. |
| B9 | `real-minor` | Normal practice for global CLIs. The image digest is what pins. |
| B10 | `dup:B8` | Same .dockerignore root-only pattern point. |
| B11 | `real-minor` | A build-time cost only. "medium" is miscalibrated. |
| B12 | `noise` | 25 MB matches GitHub's cap. The difference from 25 MiB is harmless. |
| B13 | `fix` | Node's default 5 s keepAliveTimeout is shorter than Caddy's upstream keep-alive, which can 502 a webhook. Missed comment commands aren't reconciled. |
| B14 | `fixed` | src/dryrun.ts:91-112 lock plus options check. |
| B15 | `real-minor` | Sharing the mirror is intended. Worktrees are per run (dryrun.ts:174-184). |
| B16 | `real-minor` | --state keeps dirs on purpose (resume). It only leaks a tmp dir on setup failure. |
| B17 | `real-minor` | Local mode is always #1 (dryrun.ts:31-42). Another number is user error; could validate. |
| B18 | `fixed` | src/log.ts:29-39 deepRedact. |
| B19 | `fixed` | src/cli.ts:160 redacts errors. |
| B20 | `real-minor` | main.ts:6-8 handles loadConfig. models/index.ts:43-48 still throws at import, but the process exits 1 anyway. |
| B21 | `real-minor` | The draft placeholder check is cosmetic. The real check is created on ready. |
| B22 | `noise` | Style (nested ternaries). |
| B23 | `fixed` | src/server.ts:177-198 maintenance runs even when listing fails. |
| B24 | `fixed` | src/server.ts:409 skips an already-closed PR. |
| B25 | `real-minor` | cli.ts:74 ask ignores the cancel signal. Interactive login only. |
| B26 | `real-minor` | A local dev file holding the operator's own prompts. Could warn in the usage text. |
| B27 | `real-minor` | Operator misconfiguration (env.ts:29). A .min(1) is cheap. |
| B28 | `real-minor` | Duplicate check names collide on the memo key (checks.ts:234). It's a config error; could validate uniqueness. |
| B29 | `fix` | repo-config.ts:23-26 models.review is accepted and never read: a user-facing option that silently does nothing. |
| B30 | `fixed` | src/models/credential-store.ts:164-175 rename-aside takeover. |
| B31 | `real-minor` | Handlers return plain JSON. It only bites if a handler returns something unserializable. |
| B32 | `fixed` | src/admin/socket.ts:74,86 Buffer.byteLength on lines and buffer. |
| B33 | `fix` | Design (task.ts:425) and replies (reply.ts:244) use admission.with but never admission.report: no spend, no cooldown on 429/billing. |
| B34 | `fixed` | src/models/admission.ts:169 reauthorized() clears auth cache and stop. |
| B35 | `fixed` | src/models/admission.ts:29-40 parses 2m10s. |
| B36 | `real-minor` | Stale doc comment (models/index.ts:8). API routes exist now. |
| B37 | `fixed` | src/config/repo-config.ts:177-181 llm:false without a rule stays defined and fails. |
| B38 | `fix` | env.ts:21-24: BB_PAUSED pauses only on "1"/"true". "TRUE"/"yes" silently leave the kill switch off. |
| B39 | `fixed` | src/server.ts:380-382 base_changed wins over push. |
| B40 | `real-minor` | A dev CLI resume returns an empty capture. |
| B41 | `fixed` | src/cli.ts:134-136 strips control characters. |
| B42 | `fixed` | src/cli.ts:127-129 exits 1 unless completed. |
| B43 | `fixed` | docs/setup.md:58-63 OCR login documented. |
| B44 | `real-minor` | Symlinked credentials file: an unusual operator setup. |
| B45 | `noise` | The worktree is the reviewed commit, and contain() blocks escapes. |
| B46 | `fixed` | src/agents/hunt.ts:201-213 and task.ts:423 area names inside untrusted(). |
| B47 | `real-minor` | A binding leak only on an exception path. Small. |
| B48 | `real-minor` | The lead pass is off by default. |
| B49 | `real-minor` | First over-long line counted as read. The evidence check gets slightly lenient. |
| B50 | `fixed` | src/agents/consolidate.ts:251-253 posts a qualifying member. |
| B51 | `fix` | verify.ts:271-296: when the retry loses, the original attempt's tokens/usd are added twice (inside the retry block and again after). |
| B52 | `fixed` | src/agents/verify.ts:313-318 a duplicate is confirmed only with a named target. |
| B53 | `real-minor` | The path is checked against the changed set (hunt.ts:250). A bad line only fails anchoring. |
| B54 | `real-minor` | The fallback flag is cosmetic. |
| B55 | `real-minor` | The file is written by Bumblebee itself. |
| B56 | `noise` | Tiny local admin socket replies. |
| B57 | `fixed` | src/admin/socket.ts:166-171 always settles. |
| B58 | `noise` | Server-side LOGIN_DEADLINE_MS (login.ts:44). The CLI settles on close. |
| B59 | `real-minor` | Unused alias (models/index.ts:78). |
| B60 | `real-minor` | maxInline is off by default. |
| B61 | `real-minor` | An edge case of coverage accounting. |
| B62 | `noise` | checkQuotes/related gate each verdict (verify.ts:310-322). |
| B63 | `real-minor` | Keys are fingerprint-digested per head. A body-only change at the same head is unlikely. |
| B64 | `fixed` | src/agents/verify.ts:326-329 check severity never re-rated. |
| B65 | `fix` | subagent.ts:106 adds the provider to `tried`; a transient error (5xx/ECONNRESET/timeout) then leaves the chain empty, so pick() returns "no providers configured" and the stage fails. |
| B66 | `fixed` | src/agents/subagent.ts:74-80 a finished result is memoized and returned with no charge. |
| B67 | `real-minor` | Tool output isn't wrapped as untrusted. Prompt-injection hardening, like G1. |
| B68 | `real-minor` | Pathspec magic in a model-supplied dir. Contained and harmless. |
| B69 | `noise` | aggregate.ts:162 skips suppressed/waived entries. |
| B70 | `real-minor` | Fails safe: it rejects the refutation and keeps the finding. |
| B71 | `fix` | hunt.ts:102 tells the hunter to check commit messages, but the input (hunt.ts:209-217) never includes them. |
| B72 | `real-minor` | The lead pass is off by default. |
| B73 | `fixed` | src/agents/subagent.ts:74-80 no admission pick on a memoized result. |
| B74 | `real-minor` | 16 MB of rg output with --max-count 50 is unrealistic. It returns an error, not silence. |
| B75 | `real-minor` | The retry heuristic is coarse but safe. |
| B76 | `real-minor` | OCR repeats are numbered (ocr-review.ts:235-247). Rare for other sources. |
| B77 | `noise` | Needs a path over 6000 bytes, longer than PATH_MAX. |
| B78 | `real-minor` | Memory duplication during index build. |
| B79 | `real-minor` | Only when the embedding model constant changes. Self-heals when the base moves. |
| B80 | `real-minor` | Prune order is by name, not age. It costs disk only. |
| B81 | `real-minor` | A long-sleeping review re-prepares its worktree. |
| B82 | `real-minor` | Cancellation latency in index build. |
| B83 | `noise` | One closure per sleep. Negligible. |
| B84 | `real-minor` | Header/imports before the first declaration are skipped. Search-quality nit. |
| B85 | `real-minor` | Regex performance on pathological input. |
| B86 | `real-minor` | Import graph completeness for area planning. |
| B87 | `real-minor` | Import graph completeness for area planning. |
| B88 | `real-minor` | Legacy pipeline only (pipeline.ts:244). |
| B89 | `real-minor` | Dead stats. |
| B90 | `real-minor` | A stale lock after a crash. Rare. |
| B91 | `fixed` | src/index/embed.ts:241-260 forwardOnly under the build lock. |
| B92 | `real-minor` | Only with corrupt files. |
| B93 | `real-minor` | A silent partial index. Rare. |
| B94 | `real-minor` | Performance on monorepos. |
| B95 | `real-minor` | Area-planning precision for Go. |
| B96 | `real-minor` | Prune/put race. Best-effort cache. |
| B97 | `noise` | jev.py iter_source_files sits in the unused search path. |
| B98 | `fix` | task.ts:315-317: the first index build for a repo, if it comes from a stacked PR, seeds `current` at the parent branch's merge base; forwardOnly then never lets the default branch replace it. |
| B99 | `real-minor` | After a restart, an older query id needs re-search. |
| B100 | `real-minor` | The status says done while the tool output says DEGRADED. |
| B101 | `fix` | task.ts:244 caps 7 per area (8 areas means up to 56), and task.ts:495 hard-slices the markdown at 20 000 chars mid-heading (run2's D16 was cut to "pipeline.t"). |
| B102 | `real-minor` | A bad env value. Cheap to validate. |
| B103 | `noise` | jev.py native_search is unused. |
| B104 | `fixed` | src/checks/design/task.ts:294-297 exclude plus generated filtering. |
| B105 | `noise` | A dead docstring in unused jev.py code. |
| B106 | `real-minor` | A rename edge case in path-limited diffs. |
| B107 | `real-minor` | Self-hit precision in design search. |
| B108 | `real-minor` | Performance. |
| B109 | `real-minor` | Performance (duplicate builds). |
| B110 | `real-minor` | Performance. |
| B111 | `real-minor` | Temp-file leak on a failure path. |
| B112 | `real-minor` | Python 3.11 symlink loop in a py fallback helper. |
| B113 | `noise` | jev.py ck path is unused. |
| B114 | `real-minor` | Error-message text. |
| B115 | `real-minor` | Literal grep includes the PR's own new code. The model can tell. |
| B116 | `real-minor` | py impl only. |
| B117 | `real-minor` | Bad model input degrades a screen. |
| B118 | `real-minor` | The model reads truncated JSON fine. |
| B119 | `real-minor` | Design findings aren't validated against changed files. |
| B120 | `noise` | Unverified, speculative race. |
| B121 | `noise` | recoverReply validates fields (reply-tools.ts:43-45), and submit_reply has no side effects. |
| B122 | `fixed` | src/durable/tasks/review.ts:687-697 waiver details survive the merge. |
| B123 | `noise` | Re-applying the same waiver is idempotent. |
| B124 | `fixed` | src/durable/router.ts:141,189-190 promotes the waiting entry. |
| B125 | `fixed` | src/durable/router.ts:211 drafts don't take a slot. |
| B126 | `fixed` | src/durable/tasks/review.ts:320-330 deterministic worktree removed. |
| B127 | `fixed` | Commit ca052df: the reply worktree is removed however the reply ends. |
| B128 | `real-minor` | Dead checkpoint phase. |
| B129 | `real-minor` | A dead return field. |
| B130 | `real-minor` | Stale comment (docs.ts:157 key format). |
| B131 | `noise` | Comment pedantry. |
| B132 | `noise` | jev.py jgrep path is unused. |
| B133 | `noise` | jev.py cmd_search is unused. |
| B134 | `real-minor` | Classifier calls are cheap. The cap bypass is minor. |
| B135 | `noise` | A pure rename adds no new structure to design-review. |
| B136 | `real-minor` | Files starting with "-" passed to jev.py extract (task.ts:87 has no "--"). Rare. |
| B137 | `fixed` | src/checks/design/task.ts:116-123 candidate text from the indexed revision. |
| B138 | `fixed` | src/durable/tasks/review.ts:444 settleAll. |
| B139 | `noise` | A moved base is its own action (base_changed); the replay check is push-only (router.ts:120). |
| B140 | `real-minor` | A running reply finishes on a closed PR. |
| B141 | `fixed` | src/durable/tasks/review.ts:303-312 failing check of its own. |
| B142 | `fixed` | src/durable/tasks/review.ts:573-577 a reopened finding is listed again. |
| B143 | `fix` | reply.ts:325 always links #discussion_r<id>, which is wrong for issue-comment asks; ask.source now exists (docs.ts:39). |
| B144 | `real-minor` | Dead fields. |
| B145 | `real-minor` | Dead re-exports. |
| B146 | `real-minor` | Storage growth over time. |
| B147 | `real-minor` | Same as G3. Reconcile corrects within BB_RECONCILE_MS. |
| B148 | `fixed` | Commit 2de243e: seeding is the review. |
| B149 | `real-minor` | A possible duplicate post on eventual-consistency misses. |
| B150 | `real-minor` | A rare wrong link. |
| B151 | `real-minor` | Command-parser edge cases. |
| B152 | `real-minor` | Astral-plane paths. Rare (and in two places, see D2). |
| B153 | `real-minor` | Performance. |
| B154 | `noise` | Style: `!= null` is intentional. |
| B155 | `noise` | Fingerprint identity is the design. |
| B156 | `noise` | All published text is redacted (render.ts:276, renderCheck). |
| B157 | `noise` | ast-grep always emits range.end. |
| B158 | `fixed` | src/review/aggregate.ts:182-185 reverted paths reconciled. |
| B159 | `fixed` | src/review/funnel.ts:194-204 needs overlapping lines and similar titles. |
| B160 | `fixed` | src/review/areas.ts:57-70 numstat -z. |
| B161 | `real-minor` | Hunt skipped only when numstat fails. |
| B162 | `fixed` | src/review/render.ts:83-84 fence check. |
| B163 | `fixed` | src/review/render.ts:160-161 shows detail when done. |
| B164 | `real-minor` | Paths with a trailing tab. Rare. |
| B165 | `fixed` | src/review/aggregate.ts:176 a path that left the PR is fixed. |
| B166 | `real-minor` | Learnings PR base drift. |
| B167 | `real-minor` | Fallback to the summary can duplicate. |
| B168 | `real-minor` | The double bodyLimit (server.ts:250-253, webhooks.ts:31) is harmless. |
| B169 | `fixed` | src/review/aggregate.ts:180-182 checkCoverage. |
| B170 | `fixed` | src/review/aggregate.ts:84-95 hiddenAnyway. |
| B171 | `fix` | areas.ts:32: `\.(…\|_pb2\.py\|…)$` requires "._pb2.py", so foo_pb2.py is never skipped as generated (only the ≥200-line header check catches some). |
| B172 | `real-minor` | Performance on huge PRs. |
| B173 | `fixed` | src/review/checks.ts:118-120 scope from deltaPaths/prPaths after the exclude filter (026ba4e). |
| B174 | `fixed` | src/review/checks.ts:38,283 baseline on matched node text. |
| B175 | `fixed` | src/review/ocr-review.ts:235-247 repeats numbered. |
| B176 | `fixed` | src/review/funnel.ts:105-110 pre-existing matches excluded. |
| B177 | `fixed` | src/review/funnel.ts:211-224 confirmed first. |
| B178 | `real-minor` | Dead option. |
| B179 | `fixed` | src/review/render.ts:83-84 and commit d281400. |
| B180 | `real-minor` | A GitHub limitation, dropped by decision (HANDOFF). |
| B181 | `fixed` | src/github/outbox.ts:151 marker AND bot author; reply text neutralizes markers. |
| B182 | `real-minor` | Pre-durable GitHub call without a deadline. |
| B183 | `fixed` | Commit 2de243e: closed unseen PR ignored. |
| B184 | `real-minor` | Repo rename creates a new key. |
| B185 | `real-minor` | Needs push access to plant the branch. |
| B186 | `real-minor` | Extra GraphQL payload. |
| B187 | `real-minor` | OCR emits strings. Cheap to harden in validComment. |
| B188 | `real-minor` | Coverage overstated when comments are dropped. |
| B189 | `fixed` | src/review/ocr-review.ts:82 a quota resume isn't followed by a fresh run. |
| B190 | `fixed` | src/review/ocr-review.ts:180-183 stderr/envelope only. |
| B191 | `noise` | Unverified. The lookup is keyed by refs+model and recency. |
| B192 | `fixed` | src/review/ocr.ts:38-53 signal passed. |
| B193 | `noise` | Legacy delegate path, unverified. |
| B194 | `real-minor` | Partially parsed files count as covered. |
| B195 | `noise` | Unverified and unclear claim. |
| B196 | `real-minor` | Baseline order for identical hits. |
| B197 | `real-minor` | ENOENT ambiguity can trip the breaker. |
| B198 | `real-minor` | The default data dir is absolute. |
| B199 | `real-minor` | Advisory scanner robustness. |
| B200 | `real-minor` | Unverified; edge case. |
| B201 | `fixed` | src/config/repo-config.ts:77-78 actionlint configs. |
| B202 | `noise` | Git paths can't contain NUL. |
| B203 | `real-minor` | Prototype key in severity lookup. Harden alongside B187. |
| B204 | `real-minor` | Possibly-fixed shown on newly excluded paths. |
| B205 | `real-minor` | Legacy pipeline. |
| B206 | `real-minor` | Legacy pipeline. |
| B207 | `noise` | Unverified, no defect stated. |
| B208 | `noise` | Unverified, no defect stated. |
| B209 | `real-minor` | Envelope type checks. |
| B210 | `fixed` | src/scanners/export.ts:15,33-40 symlinks skipped. |
| B211 | `fixed` | src/scanners/betterleaks.ts:97 repeats numbered. |
| B212 | `fixed` | Commit 287e881: opengrep target filter includes .mts/.cts. |
| B213 | `real-minor` | A scratch mkdir failure is infrastructure. |
| B214 | `real-minor` | No orphans in the Podman verification (HANDOFF). |
| B215 | `fixed` | src/tooluser.ts:37-40 absolute PATH entries only. |
| B216 | `real-minor` | Performance. |
| B217 | `real-minor` | Non-UTF-8 source files. Rare. |
| B218 | `real-minor` | Dead policy field. |
| B219 | `fixed` | src/scanners/advisory.ts:92-100 occurrences numbered. |
| B220 | `fixed` | Commit 5f0a475: ruff ignores checkout ignore files. |
| B221 | `real-minor` | Octopus merges. Rare. |
| B222 | `fixed` | src/scanners/export.ts:15-40. |
| B223 | `real-minor` | Performance. |
| B224 | `real-minor` | A prune/scan race. Rare. |
| B225 | `real-minor` | Legacy pipeline only. |
| B226 | `fix` | pipeline.ts:104-117: when the author merges the base branch into the PR, lastReviewedSha..head contains upstream commits. OCR (from/to) reviews code the author didn't write, and upstream-only paths are mislabelled "reverted". |
| B227 | `fix` | prompts.ts:40 replaces closing tags with "</ untrusted>", which the same regex treats as a closing tag. The neutralized text is still a variant closing tag. |
| B228 | `real-minor` | The lead pass is off by default. |
| B229 | `fix` | bumblebee-blocking.yml:46-56: `$CP.exec(`…${$X}…`)` has an unconstrained receiver, so RegExp.exec or db.exec with a template literal fails the gate as "shell injection". |
| B230 | `real-minor` | Self-hosted TypeSafe only. jev.ts never reads TYPESAFE_BASE_URL. |
| B231 | `fix` | docs/checks.md:10 says model: deep is unused, but checks.ts:235 routes deep to the main tier. |
| B232 | `fix` | docs/scanners.md:10 says ast-grep check failure is "listed", but blocking checks fail the gate. :16 says there's no refresh-osv CLI, but cli.ts:53 has one. |
| B233 | `real-minor` | MEDIUM keeps pickle advisory by design. It's misleading in a "blocking" pack; document or move it. |
| B234 | `real-minor` | persona.md:79-101 has broken fences and a duplicate heading. Output is still well-formed. |
| C1 | `noise` | Correctly refuted: ruff S607 on jev.py (fish lookup for a key). |
| C2 | `noise` | Correctly refuted: S110 try/except/pass. |
| C3 | `noise` | Correctly refuted: S310 constant https URL. |
| C4 | `noise` | Correctly refuted: S310. |
| C5 | `noise` | Correctly refuted: S603 argv list. |
| C6 | `noise` | Correctly refuted: S603 argv list with "--". |
| C7 | `noise` | Correctly refuted: S603 constant argv. |
| C8 | `noise` | Correctly refuted: S603 constant argv. |
| C9 | `noise` | Correctly refuted: dryRun is called once per CLI process. |
| C10 | `noise` | Correctly refuted: the CLI passes plain params. |
| C11 | `real-minor` | A policy point: the design index embeds the default branch through OpenAI. Opt-out via checks.design:false; operator decision (F63). The refutation quoted only a doc comment. |
| C12 | `noise` | Correctly refuted: blobRange reads snap.sha (task.ts:116-123). |
| C13 | `noise` | Correctly refuted: OCR is absent only when AI is off. |
| C14 | `noise` | A soft cap by design. |
| C15 | `noise` | Correctly refuted: mergeSha is used only when merged. |
| C16 | `noise` | Defensive: the only caller passes 8. |
| D1 | `real-minor` | Valid: index pointer policy split between task.ts and embed.ts. A refactor, not urgent. |
| D2 | `real-minor` | Valid: two diff readers. B152/B164 show the cost (the same unquote bug twice). |
| D3 | `real-minor` | Valid seam observation. A large refactor. |
| D4 | `real-minor` | Valid: three baseline matchers. |
| D5 | `real-minor` | Valid: size estimated twice. |
| D6 | `real-minor` | Valid: fpTitle bookkeeping leaks to two callers. |
| D7 | `real-minor` | Valid and the most useful design finding: the design check's own subagent lifecycle is why it misses admission.report (B33). |
| D8 | `real-minor` | Valid: repo-config knows scanner filenames. |
| D9 | `dup:D1` | Same index-pointer leak. |
| D10 | `real-minor` | Valid: repair repeats slot release. |
| D11 | `real-minor` | Valid: dry run imports the server module. |
| D12 | `real-minor` | Valid: second worker pool (part of D7). |
| D13 | `real-minor` | Valid: socket paths built twice (F24). |
| D14 | `real-minor` | Valid: placement policy read twice. |
| D15 | `dup:D4` | Same baseline matcher. |
| D16 | `noise` | Truncated to an empty heading by the 20 000-char slice (B101). |
| F1 | `fixed` | src/durable/router.ts:96-106 reopen into draft handled. |
| F2 | `fixed` | router.ts:156, docs.ts:39, reply.ts:127. |
| F3 | `real-minor` | Workspace.fetch/checkout still get no signal (pipeline.ts:88,97). Cancellation latency only. |
| F4 | `fixed` | src/durable/tasks/review.ts:320-330. |
| F5 | `fixed` | src/server.ts:177-198 prune/refresh, :335-339 per-installation catch. kick_index is F60. |
| F6 | `fixed` | src/durable/tasks/review.ts:284-298 redacted, with a fixed public message. |
| F7 | `fixed` | src/durable/tasks/review.ts:302-306. |
| F8 | `fixed` | src/durable/tasks/review.ts:612-614 shared thread kept open. |
| F9 | `fixed` | src/durable/tasks/review.ts:303-312 failing check created when none exists. |
| F10 | `fixed` | src/scanners/export.ts:53-55 rename map. |
| F11 | `fixed` | src/server.ts:93-94. |
| F12 | `real-minor` | Ordering fence (G3) and neutral-effect persistence are still open. Reconcile and the cosmetic draft check bound the impact. |
| F13 | `fixed` | docs/setup.md:14. |
| F14 | `real-minor` | A GitHub limitation, dropped by decision. |
| F15 | `noise` | Fixer's design note. |
| F16 | `real-minor` | A text heuristic on 422 bodies; acceptable. |
| F17 | `real-minor` | No GitHub auto-redelivery; the reaction tells the user. |
| F18 | `real-minor` | An accepted trade-off. |
| F19 | `noise` | A cost note. |
| F20 | `noise` | A one-time upgrade note (pre-deploy). |
| F21 | `noise` | A one-time upgrade note. |
| F22 | `fixed` | PullInfo.mergeSha (used at server.ts:403). |
| F23 | `fixed` | src/cli.ts:53-60 refresh-osv. The optional ask signal is B25. |
| F24 | `real-minor` | Same as D13. server.ts:238 still derives the login socket by replace. |
| F25 | `fixed` | Dockerfile:121. |
| F26 | `fixed` | deploy/Caddyfile:2-8,18-20. |
| F27 | `fixed` | src/git/workspace.ts:18-31 GIT_CONFIG_* env. |
| F28 | `real-minor` | An optional dedupe. |
| F29 | `fixed` | biome check is clean on structure.ts and embed.ts. |
| F30 | `dup:F1` | Reopen-as-draft. |
| F31 | `real-minor` | An acknowledged limitation. |
| F32 | `noise` | A note. |
| F33 | `fixed` | The instance lock is SQLite-exclusive now (socket.ts:45). No PID file. |
| F34 | `dup:B25` | The CLI ignores the ask signal. |
| F35 | `fixed` | src/durable/tasks/review.ts:435-436. |
| F36 | `fixed` | src/durable/tasks/review.ts:516,536. |
| F37 | `fixed` | src/durable/tasks/review.ts:409. |
| F38 | `fixed` | src/config/repo-config.ts:77. |
| F39 | `real-minor` | The returning-finding case is handled (review.ts:573-577); marker-scoped reconcile isn't done. |
| F40 | `fixed` | src/server.ts:188-198 periodic refresh. |
| F41 | `dup:G1` | Input redaction. |
| F42 | `real-minor` | inSummary isn't truncation-aware. It only matters past the 60k cap. |
| F43 | `real-minor` | Legacy pipeline. |
| F44 | `fixed` | bbtool tool user (Dockerfile:112-135, src/tooluser.ts). |
| F45 | `dup:B232` | The scanners.md refresh. |
| F46 | `fixed` | biome clean. |
| F47 | `noise` | A decision note. |
| F48 | `noise` | A decision note. |
| F49 | `dup:B232` | scanners.md ast-grep row. |
| F50 | `noise` | A note. |
| F51 | `noise` | A note. |
| F52 | `fixed` | src/review/aggregate.ts:197-204 rank in the sort. |
| F53 | `fixed` | src/durable/tasks/review.ts:835-837. |
| F54 | `fixed` | src/durable/tasks/review.ts:409. |
| F55 | `fixed` | src/durable/tasks/review.ts:630-634. |
| F56 | `dup:B33` | The admission.report half remains. Persistence is solved differently (task.ts result.json, recoverReply). |
| F57 | `fixed` | src/git/workspace.ts:18-31. |
| F58 | `fixed` | OCR runs as bbtool with HOME=/data/ocr-home (docs/setup.md:37-63). |
| F59 | `dup:G2` | Persist cooldowns. |
| F60 | `real-minor` | kick_index has no consumer (server.ts:299-302). The index builds lazily. |
| F61 | `dup:B98` | The defaultSha fix for stacked PRs. |
| F62 | `noise` | Redundant check. |
| F63 | `real-minor` | An operator decision (C11). |
| F64 | `dup:B230` | TYPESAFE_BASE_URL. |
| F65 | `real-minor` | Assumes a single process per data dir (now OS-locked). |
| F66 | `noise` | A cost note. |
| F67 | `fixed` | src/server.ts:250-253 and webhooks.ts:31 (registered twice; B168). |
| F68 | `fixed` | src/review/checks.ts:235. The docs revert is still due (B231). |
| F69 | `fixed` | bbtool tool user. |
| F70 | `real-minor` | No installable bin. A packaging choice. |
| F71 | `fixed` | biome clean. |
| F72 | `noise` | A value choice. |
| F73 | `noise` | A judgement note. |
| F74 | `noise` | Image build verified in Podman since (HANDOFF). |
| G1 | `real-minor` | Output is redacted at publish and betterleaks gates secrets. Input redaction protects only the model provider. |
| G2 | `real-minor` | A restart re-hits a 429 once, then cools again. |
| G3 | `dup:B147` | Out-of-order synchronize. |
| G4 | `fix` | 198 fallow findings enter the ledger and the consolidator one by one, which inflates "572 open" and the summary rows (B3-B5). |
