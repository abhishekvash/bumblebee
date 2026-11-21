# Task: critically review a design plan (read-only)

Bumblebee is a self-hosted AI PR reviewer (repo: this directory; read `HANDOFF.md` first). Review the plan
`plans/r4-review-plan.md` ("one review plan per PR"), written to the brief `plans/r4-review-plan-spec.md`, against
the actual code. The user approved the direction and the ceiling of 40 units (~2k changed lines per unit, ~85k lines
max; above it AI review is refused with a reason). User rule: filtering findings is fine; not reading part of the change
because of a size limit is not.

Read the code the plan cites and check:
- Is it correct against the code (file:line claims, how OCR, hunter, design, checks, verifier, consolidator and the
  durable runtime actually work)? Wrong assumptions?
- Does it really guarantee every reviewable changed line is read, and that anything unread is reported? Find gaps
  (OCR mapping, incremental reviews/deltaFrom, renames, deletions, binary, generated/excluded files, failed units).
- Durable runtime: rerun/replay safety, content keys, crash between steps, cost double-counting.
- Cross-area pass: is the interface map sound and worth its cost; what would catch more cross-area bugs for less?
- Cost, latency, parallelism and admission slots on big PRs; anything that can explode or starve other PRs.
- Retiring the legacy pipeline: anything still depending on it (config, eval, docs, CLI)?
- Simpler designs that meet the same goals; steps in the checklist that are missing, misordered or risky.

Read-only: do not edit any file except your report and do not commit. Do not run Bumblebee or call models.
Write `eval/results/self-review/r4-plan-review-fable.md`: findings by severity (high/medium/low), each with the plan
section, the code file:line, the problem and a concrete change to the plan. Then what you checked that's sound.
Real problems only. Finish with worker_done: counts per severity and your top 3 findings.
