# Atlas (M8)

Shipped:

- **Structural index** (`structure.ts`): a static import graph (TS/JS with tsconfig `paths` aliases, Python, Go in-module),
  cached on disk per SHA (`/data/atlas/<repo>/imports-<sha>.json`, `context.ts` `graphFor`). Built in ~1 s for a 130-file Go
  repo and ~15 s for the 1.7k-file monorepo; 0 ms once cached. The review plan uses it for concerns (which changed files
  belong together) and for each hunter's interface slice (names crossing review areas).

Retired in round 4: the reviewer "atlas context" section (review history + blast radius in every reviewer's user turn). It
was used only by the legacy pipeline; the funnel never sent it.

Deferred (ships only if pilot data shows a context gap):

- **Product pages + atlas editor** (features, glossary, `note_feature`, the `bb.atlas.merge` editor). They need real merged-PR
  history from pilot repos. Until then, `@bumblebee atlas <feature>` answers "no atlas page yet", and corrections are queued
  on `bb.repoState`.
