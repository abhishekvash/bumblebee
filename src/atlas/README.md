# Atlas (M8)

Shipped:

- **Review history** (`history.ts`), derived from the `bb.ledger` docs with no LLM: findings per path and area, fixed and suppressed
  counts, and noisy rules (≥5 hits, ≥50% dismissed). Shown to reviewers as background. **Never** used to escalate review depth.
- **Structural index + approximate blast radius** (`structure.ts`): a static import graph (TS/JS with tsconfig `paths` aliases,
  Python, Go in-module) of the base SHA, cached on disk per SHA (`/data/atlas/<repo>/imports-<sha>.json`).
  Built in ~1 s for a 130-file Go repo and ~15 s for the 1.7k-file monorepo; 0 ms once cached.
- **Context section** (`context.ts`): history + blast radius for the changed paths, ≤2.5k chars, labelled
  "background that may be outdated; verify against the code", in every reviewer's user turn.

Deferred by plan (ships only if the A/B shows a context gap):

- **Product pages + atlas editor** (features, glossary, `note_feature`, the `bb.atlas.merge` editor). The A/B needs real merged-PR
  history from pilot repos: run `eval/run.ts` with and without atlas context once a few weeks of ledgers exist. Until then,
  `@bumblebee atlas <feature>` answers "no atlas page yet", and corrections are queued on `bb.repoState`.
