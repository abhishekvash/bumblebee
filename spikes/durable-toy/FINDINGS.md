# M0 spike: pi-durable orchestration (step 1)

Run it with `node spikes/durable-toy/run.ts`. It covers 11 scenarios (in-process plus `kill -9` child processes); all 11 passed in 3 runs out of 3. pi-durable is pinned at 1.5.2 and Node is 26.13.

## Confirmed
- **Per-PR state doc**: `defineDocFamily({ scope: "session", family: true })`, keyed `owner/repo#n`. `tx.doc(Doc, key, seed)` creates the doc on first use.
- **Webhook commit does everything at once**: one `harness.commit`
  - de-duplicates the delivery in a Session doc,
  - reduces the event into `prState`,
  - creates the per-PR conversation on first sight,
  - enqueues the review, and
  - `tx.createTask(...)` for the free slots.
  - Docs can be read and written before and after table writes; only table **reads** after a write throw `ReadAfterWrite`.
- **Abort is not transactional**: `harness.abortTask(id)` is a separate call made after the commit. A crash between the two leaves a superseded task live. Two things cover that:
  - `recoverOnBoot()` compares slots, live tasks (`inspect()`), and `prState` generations, and re-issues the aborts;
  - the `work` phase re-checks the generation ("superseded") before doing anything expensive.
- **The abort handler** runs in a fresh invocation and commits a terminal outcome, releasing the slot and calling `kick()` in that same commit. No slot leaked in any scenario.
- **Slot rebuild**: `inspect().tasks` tells us which tasks are live. A held slot whose task isn't live gets freed on boot.
- **Debounce**: `runtime.sleepUntil` survives a restart. A push during the debounce aborts the sleeping task immediately; an abort mark doesn't wait for the sleep to end.
- **Outbox reconcile**: intent, then reconcile-by-marker, then post, then mark done. A `kill -9` right after the POST produced **no duplicate** after restart.
- **Compare-and-set finish**: `lastReviewedSha` only advances when `generation` is still ours.
- **A phase must commit progress**: returning without `runtime.commit` faults the task. The checkpoint lives at `task.state.checkpoint`.

## Design adjustments
1. `kick()` must **not drop** a waiting PR whose old review is still being aborted. It has to keep that PR in the waiting list until the abort handler releases the slot. We found this bug through the crash-before-abort scenario.
2. Aborts are applied post-commit (`applyAborts`), plus `recoverOnBoot` on every start. The reconciler task repeats the same check every 15 min as a backstop.
3. Tasks need a conversation. Each PR's system conversation is created `ownerless` in the first routing commit.

## Not yet covered (later milestones)
- Real GitHub and the outbox against real markers (M0 step 3 / M1).
- Model generations inside tasks (step 2).
