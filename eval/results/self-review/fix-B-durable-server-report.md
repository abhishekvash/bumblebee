# B-durable-server: findings report

Branch: `fix-b-durable-server` (worktree `/Users/abhishekvash/orca/workspaces/bumblebee/fix-b-durable-server`).
Checks: `npx tsc --noEmit` reports 0 errors. `npx biome check` on every file in scope reports nothing (0 errors, 0 warnings).
`npx biome check src` still has 2 errors, both from before this work and both outside my scope: `src/atlas/structure.ts:141` noAssignInExpressions and `src/index/embed.ts:146` useIterableCallbackReturn. See "Needs another area".

Commits:
- `5bc5830` admin and login sockets
- `ef773d1` router
- `0133543` reply task
- `10ce71e` review task
- `0c31039` server, reconcile task, main, log, util

| # | Verdict | Reason | Commit |
|---|---|---|---|
| 1 | DUPLICATE of 2 | | 5bc5830 |
| 2 | REAL | `JSON.parse` threw inside the `data` listener and `null` crashed the callback. Frames are now parsed through `readLines`, which validates them and destroys only the offending connection. | 5bc5830 |
| 3 | DUPLICATE of 4 | | 5bc5830 |
| 4 | REAL | `AuthPrompt.signal` was dropped. A prompt now listens on both signals, sends a `cancel` frame to the CLI, and cleans up its pending entry and listeners. The CLI aborts that prompt's `ask` (it gets a new `signal` argument). | 5bc5830 |
| 5 | DUPLICATE of 6 | | 5bc5830 |
| 6 | REAL | `runLogin` never settled if the server closed before `done`, and a rejected `ask` went unhandled. It now rejects on close, and when `ask` fails it destroys the socket, so the server aborts the login. | 5bc5830 |
| 7 | DUPLICATE of 8 | | 5bc5830 |
| 8 | REAL | `mkdirSync(mode)` does nothing to an existing directory. `preparePrivateDir` now checks that the directory is ours, is a directory and is 0700 before either listener binds. | 5bc5830 |
| 9 | DUPLICATE of 10 | | 5bc5830 |
| 10 | REAL | Lines are capped at 1 MiB, the admin socket allows 4 in-flight requests and a 5-minute idle timeout, and login has a 15-minute deadline. | 5bc5830 |
| 11 | REAL | A `null` request crashed the lookup with an unhandled rejection. Requests are now validated as an object with string `id` and `method`, the method lookup uses `Object.hasOwn`, and the response path has a `.catch`. | 5bc5830 |
| 12 | REAL | `callAdmin` now parses inside a try, checks the response envelope, and rejects a mismatched `id`. | 5bc5830 |
| 13 | REAL | `callAdmin` now rejects straight away on `close`. | 5bc5830 |
| 14 | DUPLICATE of 15 | | ef773d1 |
| 15 | REAL | `events.ts:129` maps a reopen of a draft PR to `draft`, which never reset `closed`. In `reduce`, a `draft` event on a closed PR is now treated as a reopen (epoch++, closed and merged cleared) and then held as a draft. | ef773d1 |
| 16 | REAL (style) | Replaced the nested ternary with the narrowed `event.action`. | ef773d1 |
| 17 | DUPLICATE of 18 | | ef773d1 |
| 18 | REAL | The `review` command branch of `reduce` now ignores bot authors. | ef773d1 |
| 19 | DUPLICATE of 20 | | ef773d1 |
| 20 | REAL | `burst` reset on every kick. It is now persisted in `SlotsDoc.priorityBurst`, and once the limit is reached the oldest normal item is picked explicitly. | ef773d1 |
| 21 | DUPLICATE of 22 | | ef773d1 |
| 22 | REAL | Added a `drainAsks` helper. `repair`, when not paused, now drains asks for every open catalogued PR. | ef773d1 |
| 23 | REAL | `repair` now snapshots slots before `inspect()`, and its commit re-checks that `held[taskId]` is unchanged before freeing it. | ef773d1 |
| 24 | REAL | After a restart, `recoverReply` reads the `submit_reply` call from the conversation's context. The outcome is memoized as `outcome`, and the sink map entry is deleted in `finally`. | 0133543 |
| 25 | DUPLICATE of 26 | | 0133543 |
| 26 | REAL | `say` memoizes `answering` before posting. On a retry it looks for this task's run marker from the bot before posting again. | 0133543 |
| 27 | DUPLICATE of 28 | | 0133543 |
| 28 | REAL | The reply checkout now passes an empty base SHA, which `Workspace.checkout` already supports for head-only checkouts. | 0133543 |
| 29 | REAL | Added a structured `agrees_false_positive` field to `submit_reply`. An AI finding is suppressed only when it is true. Otherwise it stays open and the reply suggests a waiver. | 0133543 |
| 30 | DUPLICATE of 29 | | 0133543 |
| 31 | REAL | The waiver and its requeue now share one commit. Requeue promotes existing pending work (keeping its reason and AI setting) and adds a gate-only request only when nothing is pending. | 0133543 |
| 32 | REAL | Outbox key and Check Run `external_id` are now `${pr}:${generation}.${taskId}`: stable across restarts of one task, different for a new task. | 10ce71e |
| 33 | DUPLICATE of 32 | | 10ce71e |
| 34 | REAL | The Check Run now gets a fixed message with the phase and task id. Logged and stored errors pass through `redactSecrets` (review and reply tasks). | 10ce71e, 0133543 |
| 35 | DUPLICATE of 36 | | 10ce71e |
| 36 | REAL | `checkRunIdFor` falls back from WorkDoc to the outbox `check.create` result, then to `findCheckRun` by external id. Both cleanup paths use it. | 10ce71e |
| 37 | REAL | Added a task-scoped `stage()` memo in WorkDoc for the checks, design, hunt, verify, consolidate and legacy AI stages. Failed outcomes are not stored, so they are retried. | 10ce71e |
| 38 | DUPLICATE of 39 | | 10ce71e |
| 39 | REAL | Supersession is now rechecked after inline comments (before thread lookup and resolve) and again before the summary upsert. | 10ce71e |
| 40 | REAL | The publish commit now merges into the current ledger. An entry that became waived or suppressed after our snapshot keeps that state, and the waiver's own requeue re-runs the gate. | 10ce71e |
| 41 | REAL | `runDesign` now also requires `p.base.config.ai`. | 10ce71e |
| 42 | DUPLICATE of 41 | | 10ce71e |
| 43 | REAL | Removed the unused `toJson` and its `JsonValue` import (`src/durable/util.ts`). | 0c31039 |
| 44 | REAL (partly) | The logger now runs `redactSecrets` over every string field and message, which catches the `Authorization: Basic` argv in execFile errors. The token still travels in git's argv (`src/git/workspace.ts:19`); see "Needs another area". | 0c31039 |
| 45 | DUPLICATE of 46 | | 0c31039 |
| 46 | REAL | `loadConfig()` now runs inside the promise chain that has the handler. | 0c31039 |
| 47 | DUPLICATE of 48 | | n/a |
| 48 | NOT A BUG | `dryRun` is a one-shot CLI command (`src/cli.ts:57`). No caller in the repo, including eval/ and spikes/, runs two in one process. A guard would only matter for a future library use. | n/a |
| 49 | DUPLICATE of 50 and 43 | | 0c31039 |
| 50 | REAL | Removed the unused `dirname`, `resolve` and `fileURLToPath` imports. | 0c31039 |
| 51 | REAL, other area | The Dockerfile declares `VOLUME /data` without creating and chowning it for uid 10001. See "Needs another area". | n/a |
| 52 | DUPLICATE of 53 | | 5bc5830, 0c31039 |
| 53 | REAL | Added an `acquireInstanceLock` O_EXCL pid file at `<data>/run/server.lock`, taken before storage opens or sockets are unlinked. A stale pid is taken over, and on Linux the pid's cmdline is checked. | 5bc5830, 0c31039 |
| 54 | DUPLICATE of 55 | | 0c31039 |
| 55 | REAL | The reconcile pass now calls `workspace.prune(7d)`. Seven days is far longer than any live or sleeping review keeps its worktree. | 0c31039 |
| 56 | DUPLICATE of 57 | | 0c31039 |
| 57 | REAL | The reconcile pass refreshes the OSV DB when `.bb-refreshed` is older than 12h, and logs failures. Concurrent refreshes (admin plus scheduled) share one in-flight promise. | 0c31039 |
| 58 | DUPLICATE of 59 | | 0c31039 |
| 59 | REAL | The sleep phase reads `hooks.everyMs()` from current config and falls back to the stored input. | 0c31039 |
| 60 | REAL, other area | The `refresh-osv` CLI command is missing in `src/cli.ts`. See "Needs another area". | n/a |
| 61 | NOT A BUG | `rules/osv-probe` exists in the real repo (it contains go.mod, package-lock.json and requirements.txt) and the Dockerfile runs `COPY rules`. The snapshot excluded it. | n/a |
| 62 | DUPLICATE of 63 | | n/a |
| 63 | NOT A BUG (latent) | `config/env.ts:67` always builds `.../run/admin.sock`, and the CLI (`cli.ts:15`) uses the same replace, so the paths match. A separate config path would need changes in config and cli, which are outside my scope. | n/a |
| 64 | DUPLICATE of 65 | | 0c31039 |
| 65 | REAL | healthz now returns 503 whenever `ok` is false. | 0c31039 |
| 66 | REAL | Added Hono `bodyLimit` (25 MB, 413) on `/webhooks`, mounted before the handler. The Caddy `request_body` limit is a separate change; see "Needs another area". | 0c31039 |
| 67 | DUPLICATE of 66 | | 0c31039 |
| 68 | DUPLICATE of 69 | | 0c31039 |
| 69 | REAL | Shutdown is idempotent. It closes the HTTP and socket servers and waits for them to drain (10s cap), forces leftover HTTP connections closed, then closes the harness. | 0c31039 |
| 70 | DUPLICATE of 23 | | ef773d1 |
| 71 | DUPLICATE of 23 | | ef773d1 |
| 72 | DUPLICATE of 73 | | 0c31039 |
| 73 | REAL | `installationRepos` failures are caught per installation and returned in `failed`. The admin `reconcile` call returns `{synced, failed}`. | 0c31039 |
| 74 | DUPLICATE of 75 | | 0c31039 |
| 75 | REAL | A failed listing now skips that repo, including close detection, and is reported in `failed`. | 0c31039 |
| 76 | DUPLICATE of 77 | | 0c31039 |
| 77 | REAL | New `route(..., {ifNotUpdatedSince})` option. Inside the commit, if `PrState.updatedAt` is newer than the moment of the GitHub fetch, the route is skipped and the delivery id is not consumed. Both open and close paths use it. | ef773d1, 0c31039 |
| 78 | DUPLICATE of 79 | | 0c31039 |
| 79 | REAL | The reconcile fast path compares base ref and SHA, and routes a change as `base_changed`. | 0c31039 |
| 80 | REAL | A title or body mismatch now routes `edited_meta`, which refreshes state without starting a review. | 0c31039 |
| 81 | REAL | The action is now chosen from the transition: closed to `reopened`, draft to `ready`, head moved to `push`, base change to `base_changed`, otherwise `edited_meta`. A reopen into draft goes through the fix for 15. | 0c31039 |
| 82 | DUPLICATE of 83 | | 0c31039 |
| 83 | REAL | Delivery ids now include the durable revision they were observed from (`epoch.generation.updatedAt`) plus the action. | 0c31039 |
| 84 | DUPLICATE of 85 | | 0c31039 |
| 85 | REAL | Reconcile now runs `out.effects` through a server-side `runEffect` (neutral check, reaction). | 0c31039 |
| 86 | DUPLICATE of 87 | | 0c31039 |
| 87 | REAL | Open catalog entries are grouped by repo once per pass. | 0c31039 |
| 88 | DUPLICATE of 89 | | n/a |
| 89 | REAL, other area | `PullInfo` has no merge commit SHA. Reconcile now passes `p.mergeSha` if it exists, so it starts working once client.ts adds the field; until then the router still falls back to the head SHA. See "Needs another area". | 0c31039 (partial) |
| 57 (also) "kick_index/kick_atlas never executed" (area theme) | REAL, no consumer exists | No index or atlas builder task exists. The router already records the durable request (`RepoState.pendingIndexSha` and `pendingMerges`). Webhook `onEffect` and reconcile effects now go to `runEffect`, which logs these at debug level. Building those tasks is feature work, not a fix. | 0c31039 |

## Needs another area
- **`src/github/client.ts` `toPull`** (finding 89): add `mergeSha: p.merge_commit_sha ?? null` to `PullInfo` (type plus `toPull`). Reconcile in `src/server.ts` already reads `mergeSha` when it exists; the cast can then be removed.
- **`src/cli.ts`** (finding 60): add `case "refresh-osv"`, which runs `const r = await callAdmin(config.paths.adminSocket, "refresh-osv", undefined, 1_900_000)`, prints `r.detail`, and sets `process.exitCode = r.ok ? 0 : 1`. Optionally, have `login`'s `ask` honour the new `signal` argument from `runLogin` (pass `{ signal }` to `rl.question`) so a server-cancelled prompt stops waiting.
- **`src/config/env.ts` and `src/cli.ts`** (finding 63, optional hardening): add `paths.loginSocket: ${d}/run/login.sock` and use it in both cli.ts and server.ts instead of the `.replace()`.
- **`Dockerfile`** (finding 51): before `VOLUME ["/data"]` and `USER bumblebee`, add `RUN mkdir -p /data && chown 10001:10001 /data && chmod 0750 /data`. A fresh named volume copies that ownership.
- **`deploy/Caddyfile`** (finding 66): inside `handle @webhook`, add `request_body { max_size 25MB }`. Optionally add a `servers { timeouts { read_body 30s } }` global option.
- **`src/git/workspace.ts:19`** (finding 44): pass the auth header through the environment instead of argv: `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.extraHeader`, `GIT_CONFIG_VALUE_0=Authorization: Basic …`. That keeps it out of execFile error messages at the source. Logs are redacted already.
- **`src/github/webhooks.ts`**: it now delegates only `kick_*` to `onEffect`. It could call the server's shared `runEffect` for all kinds to remove the duplicated neutral-check code (optional).
- **Pre-existing biome errors** outside my scope: `src/atlas/structure.ts:141` (assignment in expression) and `src/index/embed.ts:146` (forEach callback returns a value). Until those are fixed, `npx biome check src` exits non-zero.

## Unsure / notes
- Finding 15: rather than editing `events.ts` (outside my scope), `reduce` treats a `draft` event on a closed PR as a reopen into draft. A cleaner fix is a `reopened` event carrying `snap.draft`, normalized in events.ts.
- Finding 40: the merge keeps waived or suppressed only when that status changed after the publish snapshot. A stale status from our own snapshot is still overwritten as before.
- Finding 37: stage memos assume the stage outputs are plain JSON. They are already JSON-stored in WorkDoc today.
- Finding 53: on macOS (no procfs), a stale lock whose pid was reused by another live process blocks startup until someone deletes `<data>/run/server.lock`.
- Finding 4/6: `runLogin`'s `io.ask` now gets a second `signal` argument. The current CLI ignores it, which still type-checks.
