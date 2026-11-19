# M0 spike: GitHub review mechanics (step 3)

`GH_TOKEN=$(gh auth token) node spikes/github/run.ts` runs against `abhishekvash/bumblebee-sandbox#1` (private). That PR has a modified file, a deleted function, a three-line change, and a rename. Result: **15/15 passed.**

## Confirmed
- **Anchor map** (`src/github/diff.ts`, product code):
  - parses `application/vnd.github.v3.diff`;
  - RIGHT anchors work on added/context lines, LEFT anchors on deleted lines, and multi-line ranges (`start_line`, `start_side`, `line`, `side`) within one hunk;
  - lines outside the diff come back `undefined`, so they go to the summary;
  - renamed files anchor on the new path.
- **`createReview`** accepts RIGHT, LEFT, and range comments mixed in one request.
- **A single bad anchor makes the whole review fail with 422.** Bisecting isolates it: the good comments still post, and the bad one moves to the summary.
- **Reconcile by marker**: hidden `<!-- bb:run=… --><!-- bb:fp=… -->` markers survive in comment bodies, and `listReviewComments` / `listReviews` with pagination find them. This backs the outbox reconcile path.
- **`reviewThreads`** (GraphQL, paginated) maps each comment to its thread node id; first-comment body markers identify our threads.
- **Reply + `resolveReviewThread`** works with a user token.
- **Sticky summary**: an issue comment found by `<!-- bb:summary -->` is edited in place, and only one exists afterwards.

## Open, moved to M1 (user decision: verify with the App later)
- **Check Runs need a GitHub App**: user tokens get 403, as expected. M1 creates the App via a manifest.
- **`resolveReviewThread` with an installation token**: not tested yet. Docs suggest Pull requests RW is enough; M1 re-runs this script with an App token.
- Ownership check for the sticky comment (author is our App's bot user) also needs the App.

## Notes
- The spike leaves comments on sandbox PR #1. That's harmless and reusable for M1.
- Secondary rate limits weren't triggered at this volume. Chunking at about 50 comments per review, with ~1 s between mutations, stays the plan.
