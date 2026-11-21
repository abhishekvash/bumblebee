# Task: product and quality audit of Bumblebee's review output (read-only)

You are auditing Bumblebee, a self-hosted AI pull-request reviewer, **as a customer would see it**. You are not
fixing anything. You must not edit, create or delete any file in the repository except your one report file.

Repository: /Users/abhishekvash/Projects/Personal/bumblebee (branch `main`). Read `HANDOFF.md` first for what the
product does and how the review funnel works (scanners, OCR on Sol, Opus verifier, Opus hunter, Opus
consolidator, design review, inline comments vs the sticky summary, the gate).

## Input
`eval/results/self-review/backlog.md`: everything left from Bumblebee's second self-review, consolidated, with IDs:
- **A1–A24**: the inline comments it posted (what a developer sees first). Already triaged and fixed in code; judge
  them as published output.
- **B1–B234**: the "Worth a look" list in the sticky summary.
- **C1–C16**: the "Refuted by Opus" list, also shown in the summary.
- **D1–D16**: the design-review section.
- **E**: volume numbers.
- **F1–F74**: leftovers from the first-round fixer reports.
- **G1–G4**: known leftovers.

The full original output is in `eval/results/self-review/run2-review.md`, and the fixer reports are
`eval/results/self-review/fix-*-report.md`. The code moved on after that run (commit `5a32af3`): many items are
already fixed. Check items against the CURRENT code (`git log --oneline 5a32af3..HEAD` lists the fixes).

Caveat: that run reviewed the whole repo as one giant PR with an empty base, so volume is inflated compared with a
real PR. Weigh patterns, not raw counts.

## Part 1: verdict per item (B, C, D, F, G; A for quality only)
For each item, decide one of:
- `fix`: a real defect still present in the current code that is worth fixing;
- `fixed`: already fixed in the current code (cite the file:line that shows it);
- `real-minor`: real, but not worth the change (say why);
- `noise`: wrong, speculative, style or taste, or not something a reviewer should have raised (say which);
- `dup:<ID>`: the same as another item.

Read the code for every `fix` and every `fixed`. Don't trust the item's text, which may be stale or wrong. For `fix`
items, give file:line, what's wrong in one or two sentences, and the intended fix in one sentence.

## Part 2: the product view (the main deliverable)
Read the output the way a developer receiving this review would. Answer with evidence (item IDs and counts):
1. **Signal vs noise**: what share of what was shown was worth a developer's time, per source (OCR/Sol, Opus hunter,
   linters ruff/hadolint/fallow, design review, the refuted list), and per placement (inline vs summary).
2. **Patterns of noise**: the recurring kinds of low-value findings (for example: speculative "could" findings,
   defensive-coding nits, findings about test or eval code, style, restating the obvious, findings that need context
   the reviewer didn't have). Which source produces each?
3. **Patterns of misplacement**: things that were inline but should have been in the summary or dropped, and things
   that deserved to be inline but were buried in "Worth a look". Is severity calibrated?
4. **Presentation**: is the sticky summary usable (234 "Worth a look" rows, a refuted list, 16 design findings, 198
   fallow findings)? What would a developer actually read? What should be hidden, collapsed, capped or grouped?
5. **Wording**: are titles and bodies clear, concise and actionable? Give good and bad examples by ID.
6. **What's missing**: anything a user would want highlighted that isn't (e.g. a top-3, a "what to fix before
   merging", grouping by theme).

Then give **ranked product recommendations**: concrete changes to Bumblebee's behaviour (prompts, verifier and
consolidator rules, thresholds, caps, what's shown inline, summary layout, per-source policies). For each one: the
problem with evidence counts, the change (name the files or prompts involved, e.g. `src/agents/prompts.ts`,
`src/agents/verify.ts`, `src/agents/consolidate.ts`, `src/review/render.ts`, `src/review/aggregate.ts`, scanner
policies), the expected effect, and the risk (e.g. losing true positives).

## Output
Write your report to `eval/results/self-review/audit-product.md`, with these sections:
1. A one-paragraph executive summary.
2. Product findings and patterns (Part 2, sections 1–6).
3. Ranked product recommendations.
4. A **validated fix list**: only the `fix` items, grouped by area (file), each with ID, file:line, problem and
   intended fix. This list goes to a separate agent that will make the code changes, so make it self-contained.
5. A verdict table for every item: ID, verdict, one-line reason.

## Done means
- The report file exists with all five sections.
- Every item from A to G has a verdict row.
- You changed nothing else (`git status` shows only the new report file).

When finished, report with `worker_done` and include the counts per verdict and your top 5 product recommendations
in the summary.
