# Bumblebee self-review: OCR on the 20 files the subscription run missed

Sol 6.2 high on the OpenAI API. Raw OCR findings: NOT fact-checked or consolidated by Opus.

### high · `src/git/workspace.ts:19`

The Basic header contains a recoverable installation token. It is visible in Git's argv, and on fetch failure Node includes that command in `error.message`. The review task logs that message and persists it in the failed outcome; Pino's field redaction does not scrub strings. Keep the credential out of argv (for example, use Git's `--config-env` with a child-only environment) and return sanitized errors from this wrapper.

### high · `src/git/workspace.ts:63`

`git init` creates `HEAD` before `origin` is configured. A restart in that window leaves every retry fetching from a missing remote, and a concurrent review of another PR can observe the same partial state. Serialize first-time setup per mirror and validate or repair the required config on reuse, or publish the mirror atomically after setup.

### high · `src/git/workspace.ts:69`

Authenticated fetches use the mirror's stored `origin`, not the current `cloneUrl` from GitHub. After a rename or repository name reuse that origin can point to a different repo. Git also still reads global config from `HOME`, so a URL rewrite can redirect the unscoped header. Validate and use the current HTTPS endpoint for each authenticated fetch, isolate Git's global config, and scope the header to the approved endpoint.

### high · `src/git/workspace.ts:77`

`.git` can exist before `worktree add` finishes populating files. On restart, the same review generation can reuse that partial tree; a resumed reply also reuses its task-keyed tree after fetching a potentially newer head. The returned SHA is the requested one, not the SHA and contents actually on disk. Record successful materialization and verify the pinned checkout on reuse; rebuild incomplete or mismatched trees before scanning or review.

### high · `src/git/workspace.ts:79`

This checkout materializes repository symlinks. Reviewer `read_file` checks real paths, but OpenGrep and advisory scanners use `stat` on candidates and pass paths to tools, and the advisory source-line reader uses `fs.readFile` without containment. A changed symlink can make scanners read host files, with diagnostics potentially reaching the review. Use an isolated scan filesystem or validate that scanner inputs stay inside the snapshot and are regular files before opening them.

### high · `src/git/workspace.ts:130`

`loadBaseConfig` treats `undefined` as an absent policy file, so Git failures such as a corrupt object or buffer overflow can silently drop scanner config and fall back to defaults. `listTree` similarly turns a failed listing into zero focused checks, including blocking checks. Return absence only for a verified missing path in the trusted tree, and propagate operational failures so preparation fails closed.

### high · `src/github/app.ts:34`

The token handed to Git has the installation's default permissions. `src/git/workspace.ts` puts its Basic Authorization value in `git -c` argv, and Node's `execFile` includes that argv in errors that the review and reply tasks log and persist. A failed fetch can expose a reusable installation credential. Give Git a repo-scoped, contents-read credential via a non-argv channel and sanitize Git errors before logging or persisting them.

### high · `src/github/client.ts:299`

The gate result depends on the PR's base, but GitHub sees the same required check name and app on the same commit for two PRs with a shared head. `external_id` distinguishes the outbox entries, not the required check. A pass against one base can satisfy the other PR before its own review has run. Publish the gate against the PR's test merge commit, or use another GitHub-enforced context that distinguishes the base.

### high · `src/github/client.ts:332`

Outbox recovery can miss an existing run because this only reads the first page with GitHub's default `latest` filter. It can also adopt another app's run if its name and external ID match, then fail to update it. Search all pages with `filter: "all"` and require the configured App ID when matching the external ID.

### high · `src/github/diff.ts:48`

Git quotes paths using C escapes, not JSON. Valid names containing characters Git renders as `\a`, `\v`, or octal escapes can make `JSON.parse` throw and abort preparation before any security scanners run. Decode Git's path quoting or use NUL-delimited Git metadata for file identity.

### high · `src/github/events.ts:128`

A reopened draft is normalized as `draft`, but the reducer clears `state.closed` only for `reopened`. Marking it ready later still leaves `closed` set, so `kick()` skips the review; reconciliation also never emits `reopened`. Preserve the lifecycle action and have the router clear the closed state before applying draft behavior.

### high · `src/github/events.ts:203`

A rerequest queues the current generation again, but the publisher uses that generation as its outbox key. If the prior run completed, `check.create` and `check.complete` are already done, so the rescanned result never updates GitHub. Explicit review commands and waiver-triggered reruns have the same problem. Give each intentional attempt a new durable write identity while retaining that identity across crash retries.

### high · `src/github/learnings.ts:62`

Keep unchecked model text out of Git history. `bb.reply` passes `out.lesson` from a conversation that reads PR text and source files. A proposal can therefore commit a copied credential before a human sees the PR; rejecting the PR does not remove that commit. Validate the text as a bounded single-line lesson, screen it for secrets before any write, and label it as bot-drafted rather than treating the triggering writer's comment as approval of the generated wording.

### high · `src/github/outbox.ts:58`

Scope intents to the review task, not the PR generation. `publisherFor` passes `<pr>:<generation>`, but manual reviews, check rerequests, and waiver reruns can start new tasks without incrementing the generation. Those tasks reuse `check.create`, `check.complete`, and `summary.*` results from the previous task. A waiver rerun can leave the old failure in place, and a rerun with a scanner failure can leave the old success green. Use the same task-unique identity for the outbox key, Check Run external ID, and run marker; keep it stable across restarts of that task.

### high · `src/github/outbox.ts:76`

Fence GitHub mutations against supersession at the point of publication. The caller checks the generation at phase entry, but the router can supersede it while a GitHub read is in flight. For example, `upsertSummary` can finish listing comments after the abort and still send a stale PATCH; its next durable commit comes after the write. Check cancellation and current task ownership immediately before each mutation (including bisected review writes), and hold the per-PR publication slot until any in-flight mutation has settled.

### high · `src/github/outbox.ts:98`

The gate decision is PR-specific (base diff and waivers), but the required check is published under the same name on the head SHA. Two PRs in the same repo can share a head commit; a success for the waived PR can satisfy the required check for the other PR because GitHub does not evaluate `external_id` as part of a required check. Evaluate the required gate on the PR’s test-merge commit or merge-group SHA, rather than relying on a PR-specific external ID on a shared head.

### high · `src/github/outbox.ts:116`

Do not publish raw scanner diagnostics in Check Run output. OpenGrep can put a tail of stderr or stdout into `ScanResult.detail`; `computeGate` and `renderCheck` then copy it into the public-facing summary. Truncation and Betterleaks' `--redact` do not protect this path. Publish an allowlisted failure status and safe error code, and test that a sentinel credential in scanner output appears in neither the check nor the sticky summary.

### high · `src/github/outbox.ts:116`

Do not publish raw scanner diagnostics in Check Run output. OpenGrep can put a tail of stderr or stdout into `ScanResult.detail`; `computeGate` and `renderCheck` then copy it into the Check Run summary. Truncation and Betterleaks' `--redact` do not protect this path. Publish an allowlisted failure status and error code, and test that a sentinel credential in scanner output appears in neither the check nor the sticky summary.

### high · `src/github/outbox.ts:192`

These inline bodies include model-generated text and suggestion blocks verbatim. The model can quote a credential from a diff or a file it read, even when Betterleaks redacts its own output. Apply a publication-time check to the rendered bodies and suggestions and withhold or redact unsafe text before calling GitHub.

### high · `src/github/outbox.ts:223`

Make the reply and thread resolution separately reconcilable, keyed by thread. If GitHub accepts the reply but resolution fails or the process crashes first, replay sends a second “Fixed” reply because reconciliation always misses. Two fixed fingerprints grouped into one thread can also trigger two replies in a single run. Find the existing bot reply by its parent and exact operation marker, then resolve separately and verify the resolved state.

### high · `src/github/webhooks.ts:28`

The public endpoint buffers the entire body before authentication. Neither the Hono mount nor the shipped Caddy route sets a request-body limit, so oversized unauthenticated requests can exhaust process memory. Enforce a streamed byte limit before `.text()` and return 413, including for requests without `Content-Length`.

### high · `src/github/webhooks.ts:65`

Routing applies PR snapshots in arrival order, not GitHub state order. A delayed `synchronize` delivery for an older head can overwrite current state and abort the newer review; the replacement task then sees the live head mismatch and exits, leaving the current head unchecked until repair. Validate lifecycle and head/base snapshots against current GitHub state and fence stale observations before mutating the PR state.

### high · `src/github/webhooks.ts:66`

If the process stops after `route()` commits but before the detached write, redelivery returns here without recreating the draft check. Repair reissues aborts, but reconciliation skips unchanged PRs and does not execute `out.effects` even for changed ones. Persist the check intent in the routing transaction and drain it on boot and retry.

### high · `src/github/webhooks.ts:69`

Aborting after the commit does not fence an already-running publish phase. `src/durable/tasks/review.ts` checks the generation only at phase entry; a close or base change can commit while that phase is issuing GitHub writes, which do not carry a cancellation signal. Recheck the durable revision before each publish intent and serialize authoritative check updates with supersede cleanup so a stale task cannot finish the gate.

### high · `src/github/webhooks.ts:84`

This read-then-create is not serialized: distinct draft deliveries can both see no run and create duplicates. Because the effect is detached and never revalidates state, it can also post a neutral `Bumblebee` run after the same SHA has moved to a ready review that uses the same check name. Serialize gate writes and fence draft intents against the current PR state and generation before publishing.

### high · `src/github/webhooks.ts:91`

GitHub treats `neutral` as passing for required checks. Even with draft and ready events delivered in order, the same SHA keeps this passing result after the PR becomes ready: the real check is created only after fetch and preparation, and a preparation error leaves no check ID to fail. Don't publish a passing result under the required gate name for drafts; create the pending gate before fallible preparation.

### high · `src/models/admission.ts:68`

This does not enforce a daily ceiling. Concurrent and queued work can all pass `pick()` before any spend is recorded, and a worker restart resets the balance. Only successful subagents report dollars; paid lead/reply calls and failed subagents that already consumed tokens are not charged here. Also, a report after midnight can be erased by the next `pick()`. Reserve bounded spend atomically at launch against a durable UTC-day balance, then settle actual usage once per request, including failed attempts.

### high · `src/models/admission.ts:108`

The slot is keyed to the newly picked provider, not necessarily the provider that executes. On replay `runSubagent()` reuses a conversation memoized by attempt number, while it calls `pick()` again. If a memoized paid conversation is replayed when the subscription is available, it can submit paid work under the subscription slot and report its cost against the subscription. Bind the admission decision to the conversation's persisted model, or distinguish new attempts by route while keeping already-submitted requests idempotent.

### high · `src/models/admission.ts:111`

A superseded review rejects its wait but leaves its callback in `s.waiters`. When the last active call releases, it can wake that dead callback and strand a live waiter with a free slot. An already-aborted signal is also ignored, even on the immediate-acquire path. Check the signal before enqueueing and before running `fn`, remove canceled waiters, and detach listeners when waiters settle.

### high · `src/models/credential-store.ts:114`

The lock can be taken from a live writer: `modify()` holds it across an arbitrary async credential callback, but the lock mtime never changes. If the callback takes over 30 seconds, another process can update or delete credentials and the original writer can then overwrite that change with its stale snapshot. Both stale takeover and release can also unlink a replacement lock between checking and unlinking. Use a process-owned lock held through the entire read/modify/rename operation that the OS releases on process death, or a transactional store.

### high · `src/models/index.ts:77`

The reviewed tree has neither this provider nor `vendor/pi-claude-code/tsconfig.json`, which both the documented local build and the Docker build require. The runtime catch does not make those builds optional. Include the pinned vendor source or add a reproducible step to fetch/build it before those commands run; surface provider initialization failures rather than silently routing Opus to the paid API.

### high · `src/review/checks.ts:45`

Pass changed paths as literal file operands. These names come from the PR, and a leading `-` is interpreted by ast-grep as a flag without a `--` delimiter. Use `--` and validate that scan operands are regular files resolved inside the worktree; the reviewer's read-time containment does not apply to this subprocess. Also use literal Git pathspecs for the focused diff so the prompt and scan cover the same files.

### high · `src/review/checks.ts:49`

A timeout can reach here with `code: 1` and no `spawnError`, and a rejected rule can return a nonzero code with empty stdout. Both currently become a successful zero-hit run. Preserve a distinct timeout/signal state in `exec`, accept only the pinned ast-grep version's documented result statuses, and validate the JSON array and hit fields before recording success. The gate receives only findings, not `checks.failed`, so even a correctly reported failure cannot stop a `blocking: true` check from going green; make that policy explicit (the scanner docs currently describe focused checks as fail-open).

### high · `src/review/checks.ts:78`

An unrelated push can clear a failing gate without fixing the focused-check violation. The caller passes only the latest delta, and `computeGate` uses current findings, not unresolved blockers from the ledger. Run blocking deterministic checks against all matching PR paths on every head (or carry forward uncovered blockers); keep delta-only execution for advisory checks.

### high · `src/review/checks.ts:137`

Completed AI check results can disappear when this phase retries. For example, if one check finishes and a later check triggers a durable sleep, the retry reuses the first check’s completed conversation and request ID. `runSubagent` returns the newly initialized in-memory findings array, not the original tool output, so this records a successful zero-finding check. Persist the structured tool result durably and load it on resume.

### high · `src/review/finding.ts:63`

Two blocking hits of the same rule in one file share this fingerprint when the source text is identical or differs only in case. OpenGrep's baseline counts occurrences separately, but `computeGate` looks up waivers by this fingerprint, so a waiver for one occurrence also waives a newly added one. Aggregation can likewise keep a pre-existing hit instead of the new blocker. Use a case-preserving, occurrence-level identity for deterministic findings, with enough context to survive line shifts.

### high · `src/review/funnel.ts:40`

Native OCR bypasses the in-process reviewers' realpath checks. This call launches it in the PR worktree with the app's UID and inherited HOME; `--repo` and `--rule` select inputs, not a filesystem boundary. Run native OCR with a separate, restricted filesystem view and isolated HOME so PR-influenced file access cannot reach app credentials or other checkouts. Add a containment test for an out-of-tree symlink.

### high · `src/review/funnel.ts:102`

The verifier keys by revision and chunk index even though a phase retry can rerun an unmemoized OCR or check and produce a different ordered candidate list. `runSubagent()` reuses the conversation and request, but verdict IDs are interpreted as positions in the current chunk. Consolidation has the same issue with placement IDs, and the completed tool payloads currently live only in a process-local binding. Key both stages by a digest of their exact ordered inputs and persist the structured results (including evidence-read metadata) for replay.

### high · `src/review/funnel.ts:264`

This publishes verbatim source evidence in the sticky GitHub summary. Quote validation only checks that the reviewer read the text; it does not redact credentials, and truncating to 160 characters can still publish a whole secret. Show the refutation reason and source location without the raw excerpt.

### high · `src/review/gate.ts:26`

Raw tool diagnostics reach both the sticky summary and the Check Run through these reasons. For example, Betterleaks copies stderr into `detail` on an unexpected exit; `--redact` on the report does not make arbitrary diagnostics safe. Emit an allowlisted failure reason and sanitize scanner findings and diagnostics before checkpointing them, since the raw results are saved and the scanner table renders them independently of this gate.

### high · `src/review/gate.ts:37`

Blocking focused checks are gated on delta findings only. If a full review blocks on a finding in one file, a later incremental push that touches only a different file can get a successful gate while the violation is still present. The gate also receives no failure record when a blocking check cannot run. Run blocking checks over the full PR scope on every push and pass their completion records as well as their findings.

### high · `src/review/gate.ts:42`

A waiver for one occurrence also waives later, distinct occurrences with the same fingerprint. For example, Opengrep counts two identical matches on different lines of one file separately, but `fingerprint()` omits the line when `anchorText` is present. If one match was waived, adding a second can still leave the gate green. Bind waivers to an occurrence identity separate from the presentation fingerprint; if the scanner cannot track occurrences across revisions reliably, scope the waiver to the reviewed revision.

### high · `src/review/pipeline.ts:59`

A failed authenticated fetch can put the installation token in logs and durable task errors. `workspace.git()` includes the Basic auth header in `execFile` arguments; Node includes those arguments in the rejected error's message, which the phase guard logs and stores under ordinary error fields. Pass the header outside argv and replace raw Git errors with a safe diagnostic before they cross the Git wrapper.

### high · `src/review/pipeline.ts:66`

Use Git's NUL-delimited path inventory for scanner scope, not the inline-anchor parser. A binary or mode-only diff for a path with spaces can lack `---`/`+++` lines, and the fallback header regex cannot recover an unquoted path with spaces. The path then disappears; `runScanners()` drops scanners whose `applies()` returns false, so the gate can go green without recording the missing coverage. Keep `AnchorMap` for publication and record explicit inapplicability separately from a scanner that did not run.

### high · `src/review/pipeline.ts:85`

Do not fall back to the merge base when the trusted default branch cannot be established. `defaultBranch` is optional all the way from `PullInfo`, so missing metadata also takes the merge-base path. For a stacked PR that commit can be the author's unmerged parent, which would let it supply scanner ignores or disable the review. Require a verified default branch, resolve its fetched commit explicitly, and fail preparation if that trust check fails.

### high · `src/review/pipeline.ts:298`

A resumed legacy review can silently lose a completed batch's findings. `runSubagent()` reuses the durable request but reads its results from a newly initialized, in-memory binding. If the worker restarts after the request completes but before the AI phase is checkpointed, this branch accepts `done` with an empty binding as a successful review. Persist or reconstruct the structured report by request ID, and treat `done` without a report as incomplete.

### high · `src/review/render.ts:15`

Reconciliation and thread replies trust the first fingerprint marker, but `renderComment` appends the authoritative marker after model/source-controlled Markdown. An earlier marker in a genuine bot comment can make the outbox skip a needed write or make a reply target the wrong ledger entry. Parse only the validated trailing run/fingerprint footer, and require a matching bot-authored root comment and the expected run when reconciling a pending write.

### high · `src/review/render.ts:52`

The publication path emits model text, verifier quotes, and tool diagnostics without redacting their contents. Betterleaks' `--redact` only protects its own report; reviewers still receive the raw diff and can quote a credential back into an inline comment or the sticky summary (and summary overflow goes to the Check Run). Redact known secret spans before model input and add a shared sanitization boundary before persisting output for publication; replace raw scanner diagnostics with safe status messages.

### medium · `src/git/workspace.ts:22`

Git still reads the service account’s global config, so a `diff.noprefix` setting changes the patch format consumed by both `AnchorMap` and `fitDiff`. In that format `AnchorMap` can strip a real leading `a/` or `b/` directory from a filename before it reaches scanner selection. Set `--src-prefix=a/` and `--dst-prefix=b/` explicitly in `prDiff`.

### medium · `src/git/workspace.ts:23`

The Git subprocess has neither a deadline nor the durable task's abort signal, so a stalled fetch can keep a worker occupied after supersession. Patch output can also grow to 256 MiB before `fitDiff` runs, and preparation parses and checkpoints the full patch. Pass cancellation and a timeout through to Git, and bound patch output before it is buffered.

### medium · `src/git/workspace.ts:69`

`--prune` only covers the explicit refspecs supplied to this fetch. If a base branch is replaced by one under the same prefix, its old `refs/bb/base/…` ref stays in the mirror and Git cannot create the new ref. Future reviews of that branch then fail on the same mirror. Use flat, encoded destination names or explicitly retire stale refs.

### medium · `src/git/workspace.ts:79`

This creates a full checkout before the review has a durable cleanup record. If merge-base resolution, base-config loading, or Check Run creation fails, `guarded` and the abort handler cannot remove it because `prepared` was never saved. Record the deterministic checkout location before creating it so cleanup can also handle failures and restarts during preparation.

### medium · `src/git/workspace.ts:88`

Cleanup removes the checkout but not its sibling `<worktree>.scratch` directory, which holds scanner reports and exported repository files. No caller wires up `Workspace.prune`, so even successful reviews accumulate scratch data indefinitely. Give scratch an explicit lifecycle and remove it when the owning task is terminal.

### medium · `src/git/workspace.ts:123`

`--` ends option parsing but does not disable Git pathspec syntax. These callers pass exact PR filenames, so a name with glob characters or a pathspec prefix can select the wrong files, return an empty patch, or make a focused review fail. Use literal pathspecs for filtered diffs and the exact-directory lookup in `listTree`.

### medium · `src/git/workspace.ts:139`

Without `-z`, Git quotes names containing characters such as backslashes and tabs even with `core.quotepath=off`. `loadBaseConfig` sees the closing quote instead of a `.md` suffix and silently skips the focused check, even if it is blocking. Request NUL-delimited output and split on `\0`.

### medium · `src/github/app.ts:45`

GitHub still lists suspended installations, but they cannot obtain an installation token. `reconcilePass()` awaits `installationRepos()` without catching errors per installation, so one suspended installation can prevent every later installation from being reconciled on every pass. Filter out installations with `suspended_at` set and isolate per-installation failures in the reconciler.

### medium · `src/github/client.ts:142`

GitHub returns custom repository role names in `role_name`. Casting the name does not turn it into a standard permission, so a user with a custom role based on Write is denied both reviews and waivers. Use `data.permission` for the access decision; keep `role_name` only if needed for display.

### medium · `src/github/client.ts:260`

This silently truncates each thread to 20 comments. The publisher treats the returned replies as complete when deciding whether it is safe to auto-resolve, so it can miss a human reply beyond that page. Fetch all replies, or return an explicit completeness flag and skip auto-resolution when replies are incomplete or the thread cannot be matched.

### medium · `src/github/client.ts:267`

GraphQL `databaseId` is a 32-bit `Int`, but REST review-comment IDs can exceed that range. When GraphQL cannot return the ID, this either fails the query or loses the thread-to-comment match that publishing relies on. Use the full-width ID or join GraphQL `id` to REST `node_id`; don't silently substitute `0` for an ID you couldn't read.

### medium · `src/github/diff.ts:53`

Trimming the whole field drops legal trailing spaces from unquoted patch paths. The hunkless-header fallback also drops both paths for ordinary unquoted names with spaces. Because `changedPaths()` feeds scanner selection, this is more than an anchoring bug: changed files can be passed under the wrong name or disappear from the scan scope. Preserve pathname bytes and use NUL-delimited Git metadata for hunkless file identities.

### medium · `src/github/diff.ts:166`

The scanner input built from this list loses the old path for renames. OpenGrep then looks for the new path at the merge base and treats an unchanged finding in a moved file as newly introduced, potentially blocking a rename-only PR. Pass the old-to-new path mapping into the scanner and compare base findings under the corresponding head path.

### medium · `src/github/events.ts:89`

Quoted text and fenced code are parsed as live commands, so a maintainer quoting a waiver example can apply it unintentionally. The next line also slices from the first literal occurrence rather than the occurrence that matched, and `\b` accepts a prefix of a hyphenated username. Parse an explicit command line outside Markdown quotes/code and use the same match to locate the arguments.

### medium · `src/github/events.ts:157`

Issue comments and top-level review comments lose their source when normalized to the same event. The webhook refusal, the router's acknowledgement, and the waiver refusal all use the issue-comment reaction endpoint, so inline commands don't get the intended reaction. Carry `issue` vs. `review` through the command event and queued reply.

### medium · `src/github/events.ts:170`

Bumblebee tells maintainers in an inline thread to run `@bumblebee waive`, but a command entered as a reply bypasses command parsing and goes to the conversational model. The waiver is never applied. Parse explicit commands before falling back to `thread_reply`, and preserve the inline source for reactions and replies.

### medium · `src/github/events.ts:199`

GitHub can omit PR associations for fork heads, and multiple PRs can share the same head. Taking the first PR drops valid rerequests or routes to the wrong PR; the router's head-SHA guard cannot distinguish PRs that share it. Use Bumblebee's external ID or persisted check-run ID to identify the originating PR, then validate the repository and current head.

### medium · `src/github/events.ts:215`

`docs/setup.md` tells merge-queue users to subscribe to `merge_group`, but this falls through to `ignore`. GitHub requires checks on the merge group's SHA, not the original PR head, so a queue that requires Bumblebee will wait for a result that never arrives. Handle `merge_group.checks_requested`, or document that Bumblebee cannot yet be a required check for merge queues.

### medium · `src/github/learnings.ts:26`

Do not append blindly to a retained branch after its previous PR closes. A closed-unmerged PR leaves rejected lessons on this branch; the next proposal reopens those lessons along with the new one. A squash merge can also leave the old commits in the next PR's diff. Start a new batch from the current default-branch tip, or replay only explicitly pending proposals onto it. Distinguish a closed batch from a pending batch whose PR creation was interrupted.

### medium · `src/github/learnings.ts:54`

Deduplicate the append, not PR creation. If the file PUT succeeds but PR creation fails, retrying the lesson returns a branch URL without opening the PR. Substring matching can also drop a different lesson or miss a normalized multiline duplicate. Use a stable proposal ID or exact normalized entry match, then still reconcile the open PR whenever the branch has pending changes.

### medium · `src/github/learnings.ts:63`

Handle concurrent proposals to the same repository. Reply tasks can read the same blob SHA; one wins the PUT and the other gets a conflict that the caller logs and drops. Branch creation and PR creation have similar races. Serialize per repository or retry conflicts by rereading state, and treat only expected 404s as absent refs/files rather than swallowing permission or transient failures.

### medium · `src/github/learnings.ts:68`

The lookup accepts an open PR from the rolling branch regardless of its target. If the default branch changes while the PR is open, or a maintainer retargets it, the app appends to that PR and reports success even though merging it won’t update the branch reviews read. Verify the PR’s base before writing; if it differs from the current default, reconcile or refuse the proposal rather than appending to the wrong PR.

### medium · `src/github/outbox.ts:108`

An abort between check creation and the caller’s `saveWork` can strand an `in_progress` check. Cleanup only reads `Work.checkRunId`, so it misses the check even if the outbox already recorded its ID. Have cleanup consult `check.create` and reconcile a pending create by external ID without issuing another POST.

### medium · `src/github/outbox.ts:132`

Require a verified app identity when trusting markers. `BB_BOT_LOGIN` accepts `*` in production, so a user-authored comment can be selected as the sticky summary and cause the app's edit to fail; the same wildcard lets user-authored review comments suppress inline posts. Match a verified app/bot ID in production and give dry-run comments their own explicit fake identity.

### medium · `src/github/outbox.ts:168`

Only reconcile against root comments emitted by the current run. This lookup accepts any historical bot comment or reply with the fingerprint, so a finding that was fixed and returns can be treated as posted on a new head while its old thread stays resolved. Require a root comment and the exact run marker in the app-generated trailer; if available, also verify the review ID or commit.

### medium · `src/github/outbox.ts:173`

A chunk index does not identify the comments being replayed. The publish phase rebuilds groups from the live ledger, which reply tasks can change (for example, by recording a waiver). If a restart removes or regroups one finding, a completed chunk can skip new groups or attach an old thread ID to the wrong fingerprint. Freeze the ordered publication plan before the first write and persist results by fingerprint group rather than array position.

### medium · `src/github/outbox.ts:195`

Only bisect validation failures that identify inline anchors. GitHub can also return 422 for request-wide validation or spam protection. For a 50-comment chunk, this can trigger up to 99 requests before the pacing delay, then silently classify every finding as unanchorable. Inspect GitHub's structured error and headers, and propagate or back off on errors that are not specific to an anchor.

### medium · `src/github/outbox.ts:208`

Do not mark a chunk done after one read if a successful create is not yet visible. A zero ID is silently dropped from `posted` but never added to `rejected`, so the finding has neither a tracked thread nor a summary fallback. Persist the review ID returned by GitHub and reconcile its comments until each group has a confirmed ID or a definitive rejection; do not re-create a review just because the first listing is incomplete.

### medium · `src/github/outbox.ts:233`

A single inline thread can represent multiple fingerprints. If a push fixes only one, this resolves the shared thread while the other findings remain open; later reviews skip those findings because their ledger entries already have a comment ID. Before posting “Fixed” or resolving, have the caller verify that no other finding in that thread remains open.

### medium · `src/github/webhooks.ts:32`

GitHub's signature authenticates the body, not this delivery header. The durable inbox keys only on the header, so it cannot recognize a replay of an already-processed signed command under a different delivery ID. Deduplicate commands transactionally by a stable signed identifier such as the repository, comment type, and comment ID; keep the delivery ID for tracing.

### medium · `src/github/webhooks.ts:53`

A GitHub timeout or rate limit becomes a successful webhook response saying the user lacks write access. That drops an authorized command without recording work to retry. Keep confirmed denials separate from lookup failures; durably retry the authorization check, or return a retryable failure instead of acknowledging the command as refused.

### medium · `src/github/webhooks.ts:60`

An authorized `@bumblebee review` cannot start a review for a PR the app has not seen yet. The router initializes the PR with empty head/base SHAs and queues it anyway; `prepare` sees that the live head differs and exits, despite the command being acknowledged. Seed unknown PR state from `pull()` before queueing the authorized command.

### medium · `src/models/admission.ts:32`

Provider cooldowns disappear on restart. A review that reached `sleepUntil()` retains its own deadline, but other resumed or newly queued reviews get a fresh `Admission` and can immediately hit an account still under a rate limit or a six-hour billing cooldown. Persist the account's cooldown deadline and reason separately from the process-local slot and waiter state.

### medium · `src/models/admission.ts:84`

This skips the circuit state for the very provider that just failed. `runSubagent()` adds each attempted provider to `tried` before running it. If a call hits a rate limit and no paid route is usable, the next pick omits the failed provider's `retryAt`, so the phase reports the reviewer unavailable instead of sleeping and retrying. Exclude tried providers from immediate selection, but still consider their cooldown deadlines when returning an unavailable result.

### medium · `src/models/admission.ts:91`

Valid credentials don't mean the provider serves `ref.modelId`. An invalid override, or a missing Codex template that leaves the shim with no entry, still sends this route to the durable conversation. Check that the exact model resolves on this provider before selecting it, and diagnose missing models separately from missing auth so a valid same-model route can be tried.

### medium · `src/models/admission.ts:107`

Only `runSubagent()` reports failures. Design, reply, and lead all acquire a slot here without feeding their outcomes back, so a 429 or expired credential seen only by those paths never opens the circuit. Make reporting part of the admitted call contract, including non-throwing failed `sub.wait()` results, so every admitted caller updates provider state.

### medium · `src/models/admission.ts:117`

A queued call can start on a provider even after its circuit opens: `pick()` checks cooldown before async auth, and `with()` only checks capacity. Subagents also report failures after `with()` wakes the next waiter. Recheck cooldown at dispatch, record the outcome before releasing the slot, and return a typed deferral so callers can reselect or sleep rather than call the provider.

### medium · `src/models/admission.ts:129`

No caller sets `resetAt`: both failure paths in `runSubagent()` pass only a message. Any provider reset or Retry-After hint is therefore ignored and the circuit always uses five minutes, even if the quota won't reset for hours. Carry usable retry metadata from the provider result into `report()` and use the fixed interval only when no valid hint is available.

### medium · `src/models/admission.ts:138`

An already-running call can shorten a cooldown opened by another call. For example, a billing failure opens the circuit for six hours, but a concurrent call that subsequently returns a 429 replaces that with five minutes. Keep the later deadline and its associated reason so the circuit does not reopen early.

### medium · `src/models/credential-store.ts:64`

`0600` is enforced only for new writes. The supported `BB_CREDENTIALS` path can point at an existing auth file, and a read-only session will keep using it even if it is readable by other users. Check ownership and mode on the opened file before reading, and reject unsafe files with a remediation message that does not include credential contents.

### medium · `src/models/credential-store.ts:105`

If writing the owner token fails (for example, the credential volume fills up), this exits without closing the file handle or removing the newly created lock. No release callback was installed, so other credential changes stall until stale-lock takeover. Close the handle in `finally` and clean up the lock if initialization fails, preserving the original error.

### medium · `src/models/credential-store.ts:116`

Even when the old owner really crashed, two contenders can observe its stale lock before either removes it. One can remove it and acquire a fresh lock, then the other's delayed `rm()` deletes that fresh lock. Both can now write and lose a refresh or credential deletion. Use a crash-released OS lock or another scheme that cannot unlink a successor's lock; refreshing the mtime alone won't fix this race.

### medium · `src/models/index.ts:46`

The documented Astra/medium reviewer never runs by default: design selects Sol/high, and `ocrStage()` launches only `ROLES.ocr.chain[0]`, also Sol/high. The `ASTRA` chain is unused. If Astra is still required, restore the design default and schedule it explicitly in OCR. If these roles are intentionally Codex-only, document that exception; design currently has no same-model route during a Codex outage.

### medium · `src/models/index.ts:78`

This catch silently disables Claude Code even when the bundle exists but has a broken import or the provider constructor throws. The server can then send Opus work to the paid route (or skip it) with no startup diagnostic. Treat only a genuinely missing optional entry point as expected; surface other initialization failures without logging credential material.

### medium · `src/review/aggregate.ts:52`

This key drops distinct findings when one reviewer reports two bugs in the same category at the same anchor. Their fingerprints can differ and the consolidator can explicitly place both inline, but only one survives `byLoc`; the other gets no comment or summary row. Location and category are not enough to establish a duplicate. Keep distinct findings unless their identity matches or consolidation explicitly merged them.

### medium · `src/review/aggregate.ts:76`

Nearby findings from different reviewers are treated as agreement even when they describe different defects or refer to opposite diff sides. This happens before visibility filtering, so a refuted or summary-only finding can win and hide a distinct inline finding. Restrict the proximity heuristic to the legacy pass, compare side and defect identity, and only dedupe candidates that are eligible for the same placement.

### medium · `src/review/aggregate.ts:128`

`inSummary` is not equivalent to having a persistent inline comment. The next publish replaces the sticky summary using only fresh summary rows and newly rejected anchors, so an open summary-only finding disappears, even if it is detected again. Rebuild the summary from open ledger entries as well, and do not mark newly reported rows as displayed if rendering truncates them.

### medium · `src/review/aggregate.ts:129`

When a fixed finding returns with the same fingerprint, this queues it again, but `Publisher.postComments` reconciles against all historical comments for that fingerprint. It reuses the old resolved thread ID without reopening it, so the ledger says `open` while GitHub still shows the issue as resolved. Reopen the old thread explicitly, or reconcile new comments by run as well as fingerprint.

### medium · `src/review/aggregate.ts:138`

No `check:` entry can take this branch, even after a deterministic focused check successfully reruns on the file with zero hits. The scanner branch has the reverse problem: an `ok` result can close an entry for a path the scanner did not cover, such as a newly excluded path. Pass per-origin coverage into reconciliation and only resolve missing entries when that check or scanner actually covered them (including confirmed removals).

### medium · `src/review/aggregate.ts:139`

An absent AI finding is not evidence of a fix here. The legacy review prompt explicitly tells reviewers not to repeat open findings, and one successful `ai:batch` marks the origin as rerun even for files assigned to failed batches. Either case can move a still-valid finding to `unknown`. Require an explicit recheck of that finding before changing its state.

### medium · `src/review/aggregate.ts:167`

Grouping deterministic findings puts multiple fingerprints on one GitHub thread. The caller resolves by `agg.fixed` fingerprint, so fixing only one member resolves the thread even if another member is still open. Keep independently resolvable findings in separate threads, or send one fix reply and resolve only when the whole thread has no open members.

### medium · `src/review/areas.ts:57`

Human-readable numstat is ambiguous: an ordinary path containing ` => ` is taken for a rename, and Git-quoted paths keep their quotes and escapes. When preparation intersects these keys with the changed paths, affected files can disappear from a multi-area review. Parse `--numstat -z`, using the separate old/new path fields for rename records.

### medium · `src/review/areas.ts:99`

Zero weight does not mean there is nothing to review. A pure rename, executable-bit change, or deletion-only edit of one or two lines can have a weight of zero. In a multi-area review these paths are assigned to no hunter and are not listed as skipped. Keep eligible zero-weight paths in the plan; use the weight only for sizing, or give them a minimum cost.

### medium · `src/review/areas.ts:172`

The estimated line budget does not enforce `maxAreas`: with a cap of two, three independent 800-line pieces still produce three areas. The hunter dispatches all of them; its worker limit only controls concurrency. Enforce the count in the packer, allowing existing areas to grow when the cap is reached, and test that all paths remain assigned.

### medium · `src/review/checks.ts:80`

A configured `rule:` whose file is missing on base has `check.rule` set but no `ruleYaml`. That silently changes a deterministic check into a nonblocking AI check (or skips it when AI is disabled), even when `llm: false` and `blocking: true` were configured. Record the missing rule as a failed focused check and reserve the LLM-only path for checks with no `rule:`.

### medium · `src/review/checks.ts:121`

The excerpts are PR-controlled code, but this appends them outside the `<untrusted>` sections that the reviewer instructions tell the model to treat as data. Keep the instruction to inspect the matches separate and wrap the paths and source excerpts with the same `untrusted()` helper used for the diff.

### medium · `src/review/checks.ts:130`

Only the diff is budgeted. A broad rule can append thousands of excerpts and overrun the model's context window; `runSubagent` submits this string as-is. Budget the full request, including the file list and hit excerpts, and report omitted hits or review them in bounded batches.

### medium · `src/review/diff-budget.ts:25`

Selection is charged by section but applied by pathname. For example, multiple C-quoted headers parse as `?`; selecting one small section selects every section with that key, even ones that were rejected as too large. Track selected section indices (or object identities) and use the same Git-aware path parser for the omission list so reviewers can identify what to read.

### medium · `src/review/diff-budget.ts:34`

The omission notice is appended after the budget check. The fixed 5% reserve does not bound a long filename list, and callers send `.text` without another size check. Keep the complete omission list as structured data, bound the rendered notice within the remaining space, and put any fixed tool-use instruction outside the untrusted filename data.

### medium · `src/review/diff-budget.ts:34`

Neither advertised tool can recover a deleted file or the removed lines of an edited file: both read only the head worktree, and `grep` does not inspect Git history. Once an oversized deletion is omitted here, the reviewer has no way to inspect what was removed. Provide bounded, read-only access to the omitted patch or base blob, and point the notice at that tool.

### medium · `src/review/finding.ts:66`

LLM-backed focused checks are also AI findings, but their fingerprint excludes the title. They all use the check name as the rule and supply no `anchorText`, so a different defect reported later at the same line inherits the earlier defect’s fingerprint and can be silently suppressed as a false positive. Include a finding-specific discriminator for nondeterministic `check` origins too.

### medium · `src/review/funnel.ts:64`

The one-area path passes the full PR diff to `hunt()`, which uses it instead of `diffFor()`. On an incremental run, old changes can consume the prompt budget; on any zero- or one-area run, generated and repo-excluded paths re-enter the review. Use the planned paths and their delta diff even for one area, and distinguish an empty plan from a missing plan.

### medium · `src/review/funnel.ts:129`

A failed chunk or missing verdict leaves an OCR claim without a `verify` status, so a medium-or-higher claim can go inline on severity alone. Even an explicit `unverified` verdict can go inline if the consolidator selects it. Mark missing verdicts for verification candidates as unverified and enforce summary-only placement in the harness, not just in the model prompt.

### medium · `src/review/funnel.ts:154`

Proximity is not enough to discard an independent finding. A confirmed hunter issue next to an unrelated or refuted OCR claim is dropped here, before semantic consolidation can see it. Keep both for semantic deduplication and ensure the later location-based dedupe also cannot hide the surviving hunter finding behind a refuted claim.

### medium · `src/review/funnel.ts:165`

An area name is not a unique area ID. Splitting a large single-directory concern can produce several areas with the same name, so all those reviewers share one eight-finding allowance. Carry the area index or another stable ID on each hunter finding and use that for the cap.

### medium · `src/review/funnel.ts:235`

`partial` counts as coverage for the entire origin. If one hunter area fails, aggregation still treats all delta paths as re-reviewed and the publish phase changes absent findings in the failed area from `open` to `unknown`. Track completed paths per origin, or conservatively omit partial runs from reconciliation. Keep partial runs visible in the review summary instead of reporting an unqualified `done`.

### medium · `src/review/funnel.ts:240`

The publisher calls this with all findings, not the ones that passed ledger filtering. A finding suppressed by a false-positive reply can therefore reappear in the sticky summary if a later run marks it `summary`, `unverified`, or `refuted`. Apply the same per-PR suppression policy to the summary rows as to inline comments.

### medium · `src/review/pipeline.ts:129`

The scan phase never passes the durable task's abort signal to `runScanners()`, even though `ScanContext` and the scanner subprocess wrapper support it. A superseded review can keep scanning while the replacement runs or the old worktree is being removed. Pass `runtime.signal` through this wrapper and have the registry stop retrying on cancellation.

### medium · `src/review/pipeline.ts:165`

`reviewerInput()` tells legacy reviewers not to repeat entries in this slice, but aggregation treats an absent open finding on a re-reviewed path as possibly fixed. An unchanged finding can therefore become `unknown` just because the reviewer followed instructions. The next run no longer includes that entry in the slice, and aggregation can post it again. Let reviewers report still-present findings and rely on ledger-based publishing to dedupe them.

### medium · `src/review/pipeline.ts:166`

This puts PR-controlled paths and prior model-generated titles directly into the legacy review prompt, outside the `untrusted` block used for the PR body and diff. Those values can be mistaken for instructions on later runs. Serialize the ledger slice as untrusted data, with the instruction on how to use it kept outside the block.

### medium · `src/review/render.ts:53`

GitHub applies this replacement to `group.anchor`, but `AnchorMap.anchor` can shrink a multi-line finding to one line when it straddles a hunk boundary. Applying the suggestion then replaces the wrong range. Only emit an applyable suggestion when the anchor is on the RIGHT side and exactly matches the finding's path and original start/end lines.

### low · `src/git/workspace.ts:17`

`input` is never written to stdin, and no caller supplies it. Remove the option so the exported signature does not imply stdin support.

### low · `src/git/workspace.ts:50`

`BB_DATA_DIR` accepts a relative path. With one configured, `worktree add` resolves the worktree argument relative to the mirror (the Git subprocess's cwd), while subsequent filesystem operations resolve it relative to the server's cwd. Resolve both storage roots to absolute paths in the constructor.

### low · `src/github/diff.ts:137`

This nested ternary violates the review checklist. Use explicit branches so the precedence of added, deleted, and renamed states is clear.

### low · `src/github/diff.ts:177`

A LEFT anchor on a rename uses the old path as the API's file identifier. LEFT should change the line-number lookup, while `path` should identify the renamed file in the PR (the new name, with the old name as fallback for a deletion). Otherwise a 422 sends the finding to the summary rather than posting it inline. Add a rename fixture with a deleted-line anchor.

### low · `src/github/events.ts:60`

The prefix match classifies ordinary `User` accounts whose logins start with `renovate` or `dependabot` as bots. The router then skips their automatic AI reviews and drops their non-review commands even if they have write access. Use the webhook account type and an exact allowlist for any legacy machine-user logins.

### low · `src/github/learnings.ts:55`

Bound the combined learnings file, not just individual lessons. The app appends indefinitely, and the prompt builders include the merged file verbatim. Even valid short entries can eventually crowd out PR context or make model requests exceed their context limit. Set a file budget and ask maintainers to prune or consolidate before appending beyond it.

### low · `src/github/webhooks.ts:40`

Valid JSON is not necessarily a valid webhook payload: `null` or an object missing required nested fields can throw in `normalize()` and return 500. Validate the parsed `unknown` value against the relevant event/action shape and return a controlled 400 for malformed deliveries.

### low · `src/models/credential-store.ts:81`

If writing, syncing, closing, or renaming fails, the temp file can remain as a plaintext copy of the full credential store. This is especially problematic when deleting or rotating a credential. Wrap the temp file's entire lifetime in cleanup that removes it on failure without masking the original error.

### low · `src/models/index.ts:55`

The cast does not validate the environment value. A typo in `BB_OCR_EFFORT` is forwarded as `ocr review --effort <value>` on every PR, while `BB_DESIGN_EFFORT` has the same unchecked cast before durable conversation configuration. Validate both at startup so an invalid value gets a clear configuration error instead of breaking review stages.

### low · `src/models/index.ts:67`

This helper doesn't provide the advertised legacy compatibility. Neither `deep` nor `fast` maps to a role, and neither the repo review setting nor focused-check frontmatter uses the helper. It would also accept inherited keys such as `constructor` if wired in. Either remove the unused API and legacy knobs, or explicitly map the aliases at their call sites and validate role names with `Object.hasOwn()`.

### low · `src/review/checks.ts:128`

Focused-check frontmatter accepts and documents `model: fast | deep`, but both values always use the same `check` role. Honor the configured choice or remove it from the schema and docs so maintainers don't configure a setting that has no effect.

### low · `src/review/diff-budget.ts:10`

JavaScript’s multiline `^` also matches after bare CR and Unicode line separators, but Git patch records are LF-delimited. If source text contains one of those characters followed by text starting `diff --git `, this can split inside a hunk and budget the fragments separately. Recognize section headers only at the start of the string or immediately after LF.

### low · `src/review/pipeline.ts:182`

`config` is only referenced by `void config` below. Remove both the unused binding and the no-op so this path's configuration dependencies are clear.

### low · `src/review/render.ts:22`

This starts a deeply nested ternary, which the review checklist disallows. Use a `switch` on the origin kind and a small reviewer-label helper so the agreement and verification precedence is easy to read and test.

### low · `src/review/render.ts:254`

The sticky summary tells readers to see the Check Run for the rest, but this slice silently discards overflow beyond the Check Run’s budget. Large reviews can therefore lose findings from both outputs without warning. Budget both outputs at row boundaries and state how many rows were omitted (or provide a link to the full report).
