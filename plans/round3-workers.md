# Round 3: code fixes and product changes, by two Opus workers that plan first

## Context
Agent 1's audit (`eval/results/self-review/audit-product.md`) produced:
- a validated fix list of 17 items (section 4);
- 12 ranked product recommendations (section 3).

The user approved all 12 recommendations. For #11 the answer is "just an exclude glob": `exclude` already exists in
`.bumblebee.yml` (`src/config/repo-config.ts:14`). It is honoured by OCR (`funnel.ts:58`), areas and hunter
(`pipeline.ts:151`), checks (`pipeline.ts:184,235`), design (`task.ts:297`) and the AI phase (`review.ts:428,435`).
So #11 becomes:
- check whether any reviewer path ignores `exclude`, and fix it if one does;
- document `exclude` as the way to mark vendored or reference code;
- add `src/checks/design/jev.py` to this repo's own config if it has one. It has none, so docs only.

Each piece of work goes to its own Opus worker. Each worker **proposes a plan first and changes no code until the
user approves it**. A separate Opus reviewer then reviews each round before merge.

## Approach

### Workers
| worker | scope | worktree |
|---|---|---|
| **W-fix** | the 17 items in audit §4 (B13, B38, B29, B65, B51, B71, B227, B226, B171, B33, B98, B101, B143, B229, B231, B232, G4) | `new-child --name r3-fixes` |
| **W-product** | recommendations 1–12, with #11 reduced as above | `new-child --name r3-product` |

- Both start with `--agent claude --model opus --effort high --keep-open`.
- Separate worktrees, because both touch `render.ts`, `aggregate.ts`, `durable/tasks/review.ts` and `design/task.ts`.

**Overlap.** These items appear in both lists:
- G4 / product #7 (fallow);
- B101 / product #5 (design cap and truncation);
- product #12 (truncation).

To avoid doing the same work twice:
- **W-fix owns** B101 and G4.
- **W-product** drops those parts and handles only:
  - the ruff list-literal rule from #7;
  - the one-line design rendering from #5;
  - the rest of #12.

### Phase 1: plan (in parallel, read-only)
Each worker's spec says:
- **Read:** `HANDOFF.md`, the audit sections it owns, and the code.
- **Write the plan to** `plans/r3-fixes.md` or `plans/r3-product.md`. Each item gets:
  - files and functions;
  - the exact change;
  - the risk;
  - how to verify it;
  - anything it disagrees with in the audit.
- **No code edits.** No commits.
- **Report** with `worker_done`: the plan path, plus any decisions it needs from the user.

### Phase 2: user review of both plans
- I bring both plans to you, in Plannotator annotate with `gate` or in chat, whichever you prefer.
- Your feedback goes back to each worker via `orca orchestration send`, and it revises until you approve.

### Phase 3: execute, one after the other
1. **W-fix first.** It has the smaller scope and the bug fixes underneath. It implements, then runs:
   - `npx tsc --noEmit`;
   - `npx biome check src`;
   - `npx vitest run`.

   It commits on its branch.
2. **R-fix review.** A new Opus worker reviews the W-fix diff and writes `eval/results/self-review/r3-fixes-review.md`.
   - W-fix addresses the findings.
   - I merge to `main` and push.
3. **W-product goes next.** It rebases its worktree on the new `main`, updates its plan if needed, implements and
   verifies the same way.
4. **R-product review.** It reviews W-product the same way, then I merge and push.

### Rules for every worker
- Commit as `-c user.email=bot@bumblebee.local -c user.name=bumblebee`.
- Don't push. I merge.
- No Bumblebee self-review runs.
- Tests only where a behaviour is pinned down (the audit names a few: protobuf pattern, untrusted tag, opengrep
  negative). Otherwise follow the user's "no tests unless asked" rule and keep existing tests green.

## Files
- **Specs I write:**
  - `plans/r3-fixes-spec.md`
  - `plans/r3-product-spec.md`
  - later `plans/r3-review-spec.md`
- **Plans the workers write:**
  - `plans/r3-fixes.md`
  - `plans/r3-product.md`
- **Afterwards:** `HANDOFF.md` gets a round-3 status update.

## Steps
- [ ] Write the two worker specs (plan-first, scope, ownership split, rules)
- [ ] Start W-fix and W-product as Orca workers in their own child worktrees; end turn
- [ ] On `worker_done`: bring both plans to the user; relay feedback until approved
- [ ] Tell W-fix to execute; review it with R-fix; merge and push
- [ ] Tell W-product to rebase and execute; review it with R-product; merge and push
- [ ] Update `HANDOFF.md`; release the workers and worktrees

## Verification
- **Each round:**
  - tsc, biome and vitest pass;
  - the reviewer finds no unresolved high-severity findings.
- **Product round:**
  - render a summary from `run2` data as a smoke check: the "fix before merge" list, at most 25 summary rows, no
    refuted list, design at most 7 one-liners;
  - W-product builds this check from existing render tests and fixtures. It is not a new self-review run.
