# Task: plan the round-3 code fixes (Bumblebee)

Your scope is the **validated fix list in section 4 of `eval/results/self-review/audit-product.md`**: 17 items,
B13, B38, B29, B65, B51, B71, B227, B226, B171, B33, B98, B101, B143, B229, B231, B232 and G4. The audit gives
file:line, the problem and an intended fix for each. Check each one against the code yourself; the intended fix is
a suggestion, not an order.

You own B101 (design cap of 7 findings overall, built from whole findings, never sliced mid-finding) and G4 (fallow
findings kept out of the consolidator pool and the ledger/aggregate, shown as counts in the scanner table, capped
list in the check run). The product worker will not touch those parts.

Write your plan to `plans/r3-fixes.md`.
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
