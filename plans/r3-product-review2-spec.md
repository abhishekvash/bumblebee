# Task: review the second batch of round-3 product commits (read-only)

Review `07cc838..abhishekvash/r3-product` in this repo (Bumblebee, a self-hosted AI PR reviewer): 14 commits that
(1) fix the findings of the first product review (`eval/results/self-review/r3-product-review.md`, M1-M3, L1-L3),
(2) budget the check-run text per section, and (3) add input coverage: `splitDiff` so every changed line is read
(hunter, design, LLM focused checks + ast-grep match batches, legacy aiReview) instead of cut, and a summary
"Not fully reviewed" coverage warning. User principle: filtering findings is fine; not reading part of the change
because of a size limit is not. Read `HANDOFF.md` and `git show abhishekvash/r3-product:plans/r3-product.md`.

Read-only: write only your report; no commits; no model calls; don't run Bumblebee on itself. `npx tsc --noEmit`,
`npx biome check src` and throwaway checks are fine in a scratch worktree under ~/
(`git worktree add ~/bbscratch/review2 abhishekvash/r3-product`, remove it when done).

Check especially: splitDiff never loses or duplicates a +/- line (renames, binary, deletions, no-newline markers,
quoted paths, a huge single hunk); durable memo/requestId keys for the new per-part conversations are unique and
stable across reruns, and replay after a crash doesn't re-run or double-count parts; failed parts surface in the
coverage line and don't fail open; findings from parts merge and dedupe correctly (line anchors relative to the
full diff); the first review's findings are really fixed; cost/latency blowups (parallelism, admission slots).

Write `eval/results/self-review/r3-product-review2.md`: findings by severity (file:line on the branch, problem,
trigger, fix), then what you checked that's fine. Real problems only. worker_done with counts and top findings.
