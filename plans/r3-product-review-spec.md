# Task: review the round-3 product changes (read-only)

You are a senior reviewer. Review the diff `main..abhishekvash/r3-product` in this repo (Bumblebee, a self-hosted AI PR
reviewer). Read `HANDOFF.md` for context, `plans/r3-product.md` on that branch (`git show abhishekvash/r3-product:plans/r3-product.md`)
for intent, and sections 2-3 of `eval/results/self-review/audit-product.md` for the product problems.

Do not edit any file except your report; do not commit. Do not run Bumblebee against itself or call models.
You may run `npx tsc --noEmit`, `npx biome check src` and throwaway checks only in a scratch dir under ~/ (e.g.
`git worktree add ~/bbscratch/review-product abhishekvash/r3-product`), and remove that worktree when done.

For each commit check: does it fix the stated problem; is it correct (edge cases, crash/replay in the durable
runtime, concurrency, abort signals, the gate never failing open, untrusted input); does it break other callers;
is it simpler than it could be. Read the surrounding code, not just the hunks.

Write `eval/results/self-review/r3-product-review.md` (in THIS worktree, /Users/abhishekvash/Projects/Personal/bumblebee):
findings ordered by severity (high/medium/low), each with file:line on the branch, the problem, a concrete trigger,
and the fix. Then a short list of things you checked that are fine. Report only real problems; no style nits.
Finish with worker_done: counts per severity and the top findings.

Also judge the product effect: render (throwaway script) a summary and check run from realistic fixture data and say
whether a developer would now find what to fix quickly, whether anything important is hidden (e.g. a real finding
that can no longer reach the PR, a gate-blocking item missing from "Fix before merge"), and whether the verifier and
hunter prompt changes could drop true positives. Note: commit 6a200d5 removed same-hunk grouping of inline comments;
check that replies, fingerprints and the ledger still work for the old grouped threads already posted on open PRs.
