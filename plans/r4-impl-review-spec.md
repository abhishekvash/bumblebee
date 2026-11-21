# Task: review the round-4 implementation (read-only)

Review `main..abhishekvash/r4-review-plan` (Bumblebee, a self-hosted AI PR reviewer): 11 commits implementing
`plans/r4-review-plan.md` on that branch ("one review plan per PR": one checkpointed plan of 100k-char content-keyed
units read by hunter, design and LLM checks; OCR coverage via preview + manifest; coverage check; unread paths carried
forward; size policy nudge >3 / refuse >8 units unless forced by `@bumblebee review --force` or the
`bumblebee:force-review` label from a writer; forced reviews limited to one Opus slot; consolidator budget with group
passes; legacy pipeline and eval/ deleted). Read `git show abhishekvash/r4-review-plan:HANDOFF.md` and the plan
(including its deviations section and Appendix A of plan-review findings) first.

User rules: filtering findings is fine; not reading part of the change because of a size limit is not (anything
unread must be reported). No tests. Read-only: write only your report, no commits, no model calls, don't run Bumblebee
on itself. tsc, biome and throwaway checks are fine in a scratch worktree under ~/
(`git worktree add ~/bbscratch/r4 abhishekvash/r4-review-plan`; remove it when done).

Check especially: the coverage guarantee end to end (inventory invariant, renames, deletions, binary, excluded and
generated files, carried paths, incremental reviews, failed units and their retry); false "Not fully reviewed"
warnings; durable replay/crash safety and content keys; the force override (authz: only writers, label persistence,
--force head-only, can't be triggered by PR content or forks); the per-task slot limit can't deadlock or starve;
consolidator group/final passes don't lose or duplicate findings; the gate never fails open and never fails on size;
nothing still references deleted legacy/eval code; the plan's Appendix A findings are actually addressed.

Write the report to `/Users/abhishekvash/Projects/Personal/bumblebee/plans/r4-impl-review.md` (eval/ no longer exists):
findings by severity (file:line on the branch, problem, concrete trigger, fix), then what you checked that's fine.
Real problems only. worker_done with counts and top findings.
