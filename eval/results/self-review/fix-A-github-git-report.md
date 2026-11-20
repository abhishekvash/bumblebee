# Area A-github-git: validation and fix report

Branch: `fix-a-github-git` (worktree `/Users/abhishekvash/orca/workspaces/bumblebee/fix-a-github-git`)

Commits:
- `6b9c796` git/workspace + app (token channel, errors, mirror/worktree robustness, pathspecs, fail-closed reads)
- `288f672` diff parser (quoting, spaces, rename anchors, ternary)
- `521e5bf` client (permission, threads, 64-bit ids, check-run lookup)
- `bbdd069` outbox (run-unique intents, fence, redaction, reconcile, bisect, fixed reply/resolve)
- `7f83731` learnings
- `35d312b` webhooks + events

Checks: `npx tsc --noEmit` exits 0. `npx biome check src --diagnostic-level=error` reports only 2 errors, both already on the base commit and outside my scope (`src/atlas/structure.ts:141`, `src/index/embed.ts:146`). My 8 files have 0 errors and 1 warning: the existing `noExplicitAny` on the `Json` type in `events.ts:67`.
I also ran a throwaway smoke script (not a test file) against a local repo. It confirmed:
- C-quoted, `\v` and trailing-space paths parse.
- A ref prefix conflict is retired.
- Checkout reuse works.
- `:(literal)` pathspecs work.
- The token is absent from git error text.

## Findings

| # | Verdict | Reason | Commit |
|---|---|---|---|
| 1 | REAL | `input` option unused; removed (replaced by `url`/`signal`). | 6b9c796 |
| 2 | REAL | Auth header was in argv and Node puts argv in `error.message`. It now goes via `GIT_CONFIG_COUNT/KEY/VALUE` env, scoped `http.<url>.extraHeader`. Errors (message + stderr) pass through `redactSecrets`. | 6b9c796 |
| 3 | REAL | Global config was read. Now `GIT_CONFIG_GLOBAL=/dev/null` plus explicit `--src-prefix=a/ --dst-prefix=b/`. | 6b9c796 |
| 4 | REAL (partial) | Added a 15-min timeout and an optional `signal` to `git()`. Callers don't pass the task signal yet, and the patch size bound is not done (see Needs another area). | 6b9c796 |
| 5 | DUPLICATE of 2 | | 6b9c796 |
| 6 | REAL | Storage roots are now `resolve()`d to absolute paths in the constructor. | 6b9c796 |
| 7 | REAL | `init --bare` and `config` are re-applied on every fetch (idempotent, repairs a half-set-up mirror). Fetches are serialized per mirror in-process. | 6b9c796 |
| 8 | REAL | Fetch now uses the current `cloneUrl` directly (stored origin is also refreshed). The header is scoped to that URL and global config is isolated. | 6b9c796 |
| 9 | REAL | `retireConflictingRefs()` deletes local `refs/bb/*` refs that prefix-conflict with a fetch destination. | 6b9c796 |
| 10 | REAL | A worktree is reused only if `HEAD` equals the requested SHA and the tracked tree is clean; otherwise it is removed and rebuilt. | 6b9c796 |
| 11 | REAL (mitigated) | Checkouts now use `core.symlinks=false`: symlinks become plain files containing the link text, so scanners and readers can't follow them to host files. Trade-off: repos that rely on in-tree symlinks are scanned as text stubs. | 6b9c796 |
| 12 | REAL, needs another area | Cleanup can't find a checkout created before `prepared` is saved. `Workspace.remove` is idempotent, so the caller can record the deterministic path first. | n/a |
| 13 | REAL (partial) | `remove()` now also deletes `<worktree>.scratch`. Wiring `Workspace.prune` is in another area. | 6b9c796 |
| 14 | REAL | Filtered `prDiff` and `listTree`/`showFile` use `:(literal)` pathspecs. | 6b9c796 |
| 15 | REAL | `showFile` returns `undefined` only when `ls-tree` verifies the path is absent or not a blob; any git failure throws. `listTree` throws instead of returning `[]`. Preparation now fails closed. | 6b9c796 |
| 16 | REAL | `ls-tree -z`, split on NUL. | 6b9c796 |
| 17 | REAL (partial) | The git token is now minted with `permissions: { contents: "read" }` and passed via env, and errors are redacted. Not repo-scoped: `token()` has no repo argument. | 6b9c796 |
| 18 | REAL (partial) | `installations()` filters out `suspended_at`. Per-installation error isolation in `reconcilePass` is in another area. | 6b9c796 |
| 19 | REAL | Uses `data.permission` (base level), not `role_name`. | 521e5bf |
| 20 | REAL | Threads fetch 100 comments. When `totalCount` is larger, replies come from the REST list (`in_reply_to` = root). | 521e5bf |
| 21 | REAL | Uses `fullDatabaseId` (BigInt string). Threads without an id are skipped, never mapped to `0`. | 521e5bf |
| 22 | REAL (design), not fixed | The required check is per head SHA, so two PRs with the same head share the result. Fixing it means publishing against the test-merge commit, which is an architecture change in review.ts. See "Unsure". | n/a |
| 23 | REAL | `findCheckRun` paginates with `filter: "all"` and requires our App id (passed into `OctokitPort` from `GitHubApp`). | 521e5bf |
| 24 | REAL | Replaced `JSON.parse` with a git C-quote decoder (named escapes, octal bytes, UTF-8). | 288f672 |
| 25 | REAL | Field is no longer trimmed: only git's trailing TAB is stripped. Hunkless headers with unquoted spaces are split at the `a/P b/P` midpoint. | 288f672 |
| 26 | REAL (style) | The nested ternary is now explicit branches. | 288f672 |
| 27 | REAL, needs another area | OpenGrep base export uses the new path for renames. `FileDiff.oldPath` is available; the fix belongs in the scanner/pipeline. | n/a |
| 28 | REAL | Anchors always use the PR file's new path (old path only for deletions); LEFT only changes the line lookup. | 288f672 |
| 29 | REAL | Bot login match is now exact (`dependabot`, `dependabot-preview`, `renovate`, `github-actions`, or `[bot]` suffix); `type === "Bot"` still applies. | 35d312b |
| 30 | REAL | Commands are parsed only on lines outside fenced code and `>` quotes. Arguments are sliced from the actual match. The mention must not be followed by a word character or `-`. | 35d312b |
| 31 | REAL, needs another area | A reopened draft is normalized to `draft`, and the router's draft branch never clears `closed`. Changing only events.ts would lose the draft handling, so the router must change. | n/a |
| 32 | REAL (partial) | Comment events carry `source: "issue" \| "review"`, and the webhook refusal reaction uses it. The router's `eyes` reaction and reply-task reactions still hard-code `issue`. | 35d312b |
| 33 | REAL | An explicit verb (`waive`/`review`/`atlas`/`forget`) in a thread reply is now a command. A free-form mention in a thread stays `thread_reply`. | 35d312b |
| 34 | REAL | Rerequest PR is taken from our `external_id` (`owner/repo#n:...`, repo-checked), falling back to `pull_requests[0]`. | 35d312b |
| 35 | REAL | Outbox key and Check Run `external_id` now include the task-unique run id (`<gen>.<taskId>`), stable across crash retries of that task. Reruns (command, rerequest, waiver) publish fresh. | bbdd069 |
| 36 | REAL, not fixed | `merge_group` is ignored, but `docs/setup.md:14` tells users to subscribe to it. Docs are out of scope and implementing merge queues is a feature. | n/a |
| 37 | REAL | If the latest learnings PR is closed and the branch head equals that PR's head (nothing pending), the branch is reset to the default tip. A branch with no PR yet (interrupted creation) is kept. | 7f83731 |
| 38 | REAL | Exact normalized-line dedupe. The PR is reconciled on every call, including when the lesson already exists. | 7f83731 |
| 39 | REAL | File budget of 20k chars: over it, the proposal throws and asks maintainers to prune. | 7f83731 |
| 40 | REAL | Lesson is collapsed to one line, ≤500 chars, `redactSecrets` applied before any write, and labelled "drafted by Bumblebee". | 7f83731 |
| 41 | REAL (partial) | Only 404 counts as absent. A 422 on branch create (race) is tolerated, the PUT retries once on 409/422, and PR creation 422 re-reads the open PR. No per-repo serialization. | 7f83731 |
| 42 | REAL | An open PR whose base differs from the default branch is retargeted (PATCH base). | 7f83731 |
| 43 | DUPLICATE of 35 | | bbdd069 |
| 44 | REAL (partial) | `#fence()` calls `context.abortSignal.throwIfAborted()` right before every outbox mutation, including each bisected `createReview` and after `upsertSummary`'s listing. The phase context carries the invocation abort signal (pi-durable `scheduler.js:2037`). Writes outside the outbox (e.g. `guarded`'s failure update) are not fenced. | bbdd069 |
| 45 | DUPLICATE of 22 | | n/a |
| 46 | REAL, needs another area | Cleanup only reads `Work.checkRunId`; it should consult the `check.create` outbox intent. | n/a |
| 47 | REAL | `completeCheck`/`ensureCheck`/summary/inline bodies pass through `redactSecrets`. This redacts but does not allowlist (see Unsure). | bbdd069 |
| 48 | DUPLICATE of 47 | | bbdd069 |
| 49 | REAL (low), needs another area | `review.ts:161` uses `*` only in dry run, but `BB_BOT_LOGIN` (`env.ts:27`) accepts `*`. | n/a |
| 50 | REAL | Reconcile accepts only root comments (`inReplyTo === null`) that carry this run's marker. | bbdd069 |
| 51 | REAL (partial) | Chunk intents are keyed by a hash of the chunk's fingerprint groups, not position, so a regrouped replay is a new intent. The full plan is not frozen. | bbdd069 |
| 52 | REAL | Inline bodies, including suggestion blocks, and the review body are redacted at publication. | bbdd069 |
| 53 | REAL | Bisect only when a 422 mentions an anchor field (line/path/position/hunk/side/diff). Other 422s propagate. This is a heuristic. | bbdd069 |
| 54 | REAL | After posting, the listing is retried up to 3× (1s pacing). Groups still unconfirmed go to `rejected` (summary fallback) instead of being silently dropped. | bbdd069 |
| 55 | REAL | Reply and resolve are separate intents keyed by thread. A pending reply is reconciled by parent + run marker. | bbdd069 |
| 56 | REAL, needs another area | The caller resolves a shared thread when one of its fingerprints is fixed. The outbox is now per-thread (one reply), but the "all fps fixed" check belongs in review.ts. | n/a |
| 57 | REAL | Hono `bodyLimit` (25 MiB, streamed, works without Content-Length) returns 413 before `.text()`. Caddy is out of scope. | 35d312b |
| 58 | REAL | Comment deliveries are deduped by `<event>:<pr>:<commentId>` rather than the delivery header. | 35d312b |
| 59 | REAL | A non-object payload or a `normalize()` throw returns a controlled 400 (logged). | 35d312b |
| 60 | REAL | A permission lookup failure returns 503 with a `confused` reaction and records nothing; only a confirmed denial gets 👎. | 35d312b |
| 61 | REAL | Before routing a `review` command for an unseen PR, the webhook seeds state from `pull()` via a synthetic `opened`/`draft` route. | 35d312b |
| 62 | REAL, needs another area | Out-of-order `synchronize` deliveries need a router or GitHub-state fence. | n/a |
| 63 | REAL (partial) | The draft effect now revalidates state when it runs. Persisting effects in the routing transaction and draining them on boot is router work. | 35d312b |
| 64 | DUPLICATE of 44 | Also needs a revision recheck in review.ts. | bbdd069 |
| 65 | REAL | Draft-check writes are serialized per PR in-process and fenced: skipped unless the PR is still draft, open, on that head. | 35d312b |
| 66 | REAL (design conflict) | `neutral` counts as passing for required checks. PLAN.md:84/134 asks for neutral on drafts, so I kept it. The real gap is a ready PR whose preparation fails before `ensureCheck` (review.ts). | n/a |
| 67 | REAL, needs another area | `server.ts:172` never passes `onEffect`, so `kick_index`/`kick_atlas` are dropped. | n/a |

## Needs another area

1. **src/durable/router.ts (#31)**: in `reduce`, case `"pr"`, the draft branch must also clear the closed state when the PR was reopened. Have events.ts carry the lifecycle (e.g. add `reopened: true` to the event, or a new action `reopened_draft`). Then in the router run the `epoch++ / closed=false / merged=false / leadConversationId=null` block before the `action === "draft"` early return. Reconciliation (`server.ts:233`) should send `reopened` when `st.closed && p.state === "open"`.
2. **src/durable/router.ts:150 and src/durable/docs.ts PendingAsk (#32)**: use `event.source ?? "issue"` for the `eyes` reaction, add `source` to `PendingAsk`, and use it in `src/durable/tasks/reply.ts` reactions.
3. **src/review/pipeline.ts / src/durable/tasks/review.ts / src/durable/tasks/reply.ts (#4)**: pass the task signal to git. Thread `signal?: AbortSignal` through `Workspace.fetch/checkout` (git already accepts `opts.signal`). Bound the patch before buffering, e.g. pass a smaller `maxBuffer` or check `--shortstat` first.
4. **src/durable/tasks/review.ts prepare (#12)**: save the deterministic worktree path (`Workspace` worktree for `pr<n>-g<gen>`) into `Work` before calling `prepare()`, so `guarded`/abort can `remove()` it.
5. **src/server.ts (#13, #18, #67)**:
   - Schedule `workspace.prune(maxAge)` (nightly); this covers #13.
   - In `reconcilePass`, wrap each installation's `installationRepos` and its loop in try/catch; this covers #18.
   - Pass `onEffect` to `mountWebhooks` and handle `kick_index`/`kick_atlas`; this covers #67.
6. **src/durable/tasks/review.ts:256-262 (#47)**: the `guarded` failure path calls `updateCheckRun` directly (not via the outbox) with `message.slice(0,500)`. Wrap it in `redactSecrets()`, or better, publish a fixed message with the phase name. Git errors are already redacted at the source.
7. **src/durable/tasks/review.ts (#46)**: on cleanup/abort, if `w.checkRunId` is null, read the `check.create` intent from `OutboxDoc`. Its key is now `${pr}:${gen}@${gen}.${taskId}`, built in `Publisher` from `runKey` + `runId`. Complete that check.
8. **src/durable/tasks/review.ts:516-523 (#56)**: before `resolveFixed`, skip when any other ledger entry with the same `threadId` is still `open`.
9. **src/durable/tasks/review.ts (#66)**: create the pending `Bumblebee` check (outbox `ensureCheck`) before fallible preparation, so a ready PR never keeps the draft's neutral result.
10. **src/scanners/opengrep.ts (#27)**: for renamed files, export the base copy from `oldPath` (from `AnchorMap.files`) and compare base findings under the head path.
11. **src/config/env.ts:27 (#49)**: refuse `BB_BOT_LOGIN="*"` outside dry run.
12. **src/durable/router.ts (#62, #63)**:
    - Fence `pr` snapshots against regressions, e.g. ignore a `synchronize` whose head is an ancestor of the stored head, or re-read `pull()`; this covers #62.
    - Persist `neutral_check` effects in the routing commit and drain them on boot; this covers #63.
13. **docs/setup.md:14 (#36)**: remove the `merge_group` advice, or state that Bumblebee can't yet be a required check for merge queues.

## Unsure / worth a look

- **#22/#45** (shared head SHA across PRs): this is a real GitHub limitation. Fixing it needs a decision on publishing gates against `refs/pull/N/merge`; I left it alone.
- **#47**: I chose redaction over an allowlist for scanner `detail`. Redaction keeps diagnostics useful but only catches credential shapes.
- **#53**: the anchor-error detection is a text heuristic on GitHub's 422 body.
- **#60**: a 503 makes the delivery visible as failed, but GitHub does not auto-redeliver. The `confused` reaction tells the user to retry.
- **#11**: `core.symlinks=false` changes what scanners see for repos that legitimately use symlinks.
- **#10**: reuse now runs `git status --porcelain --untracked-files=no` on the worktree, which costs a little on very large trees.
- **Outbox key format changed** (`<pr>:<gen>` became `<pr>:<gen>@<gen>.<taskId>`), and so did the Check Run `external_id` (`:<runId>` suffix). In-flight reviews from before the deploy will not reconcile against their old intents and may post once more after the upgrade.
- **Comment dedupe key change (#58)**: an in-flight redelivery of an already-routed comment, routed under its old delivery id, will route once more after the upgrade.
