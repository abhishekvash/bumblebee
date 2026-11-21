# Task: plan the round-3 product changes (Bumblebee)

Your scope is the product recommendations in section 3 of `eval/results/self-review/audit-product.md`. The user
approved all of them, with these adjustments:

1. Lead the sticky summary with "Fix before merge (N)", linking each inline or blocking finding. Rewrite the gate line
   to say it covers blocking scanners only (AI findings are advisory). Fold the pipeline telemetry into a collapsed
   "How this review ran".
2. "Worth a look" shows only confirmed-medium-and-above and hunter rows: sorted by severity then path, grouped by
   file, with severity icons, capped at about 25 with "+N more in the check run". Lows, unverified OCR items and
   linter rows move to the check run.
3. Hide the refuted list from the PR (count stays in telemetry; rows go to the check run, with a reason in words).
4. Verifier: teach reach (vendored, unused, legacy, off-by-default, dev-only code is unusual reach; grep callers
   first), lower `degraded × specific` to low, and treat a gate bypass as security.
5. Design section: one line per finding with the full text folded. **The other worker owns the cap of 7 and the
   whole-finding truncation (B101)**; you only change how each finding is rendered.
6. Only offer a GitHub suggestion when it is real replacement code: prompt rule plus a harness check (no prose, no
   `...` placeholders, plausible line count). Otherwise show a plain code block.
7. Linters: **the other worker owns keeping fallow out of the consolidator and ledger (G4)**. You do the ruff part:
   don't raise ruff S603/S607/S310/S110 when the call is a list literal (or drop those codes by default), and label the
   scanner table with advisory/blocking.
8. Distinct defects get their own explanation, not a title-only footnote: group into one thread only when the
   consolidator merged them by root cause.
9. Unverified OCR claims get real titles (or are dropped from anything a user sees).
10. Give the hunter a way inline: its checked findings count like verified OCR ones in the consolidator.
11. Reference-only code: **just the existing `exclude` glob** in `.bumblebee.yml`. Check that every reviewer path
    (OCR, hunter, verifier, consolidator, checks, design, scanners where sensible) honours `exclude`, fix any gap,
    and document `exclude` as the way to mark vendored or reference code. No new config key.
12. Never truncate in the middle of a row: render lists last, cut at row boundaries with "+N more in the check run".
    (Design-section truncation is the other worker's.)

The code fixes worker will merge first; you will rebase onto its result before implementing. Plan against the
current code and flag places where you expect to collide with B101/G4.

Write your plan to `plans/r3-product.md`.
## Rules (both phases)
- Repo: Bumblebee, a self-hosted AI PR reviewer. Read `HANDOFF.md` first, then
  `eval/results/self-review/audit-product.md` (the product audit this work comes from).
- You work in your own git worktree (the current directory). Another worker changes the same repo in a different
  worktree, so stay inside your scope.
- **Phase 1 (now): plan only.** Read the code and write your plan file. Do not edit any other file and do not commit.
  Decide open questions yourself, using the audit and the code; note each decision and its reason in the plan. Report
  with `worker_done` (plan path, a short summary). Phase 2 (implementation) comes later as a follow-up message.
- Plan format, per item: files and functions, the exact change, the risk, how to verify it, and anything in the audit
  you disagree with (with evidence). End with an ordered checklist.
- **Phase 2 (when told):** implement the plan. Before each commit run `npx tsc --noEmit`, `npx biome check src`
  and `npx vitest run`, and keep them green. Commit with
  `git -c user.email=bot@bumblebee.local -c user.name=bumblebee commit`. Do not push or merge.
- Only add tests where the plan pins a specific behaviour (the audit names a few). Keep existing tests green.
- Never run a Bumblebee review against itself (`bumblebee review`, dry runs or eval runs that call models).
