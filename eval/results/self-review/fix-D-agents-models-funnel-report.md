# Area D (agents / models / funnel): self-review fix report

Branch: `fix-d-agents-models-funnel`. Commits:
- **A** `0bb49f6`: subagent runner, reviewer tools, admission controller
- **B** `ed97952`: evidence, hunter, verifier, consolidator, lead, prompts
- **C** `87ecb66`: funnel, pipeline, OCR, areas, diff budget
- **D** `1f7e3d5`: CLI, dry run, models/index, credential store

Checks: `npx tsc --noEmit` reports 0 errors. `npx biome check` on every file I touched reports 0 errors. `npx biome check src` still reports 2 errors, both in files I did not touch and was not allowed to edit: `src/atlas/structure.ts:141` (noAssignInExpressions) and `src/index/embed.ts:146` (useIterableCallbackReturn). Both were already there before this branch.

No tests were written or run. No AI or paid-API calls were made. I spot-checked three things in scratch repos: Git's `-z --name-status` output, `fitDiff` on quoted and deleted paths, and that `ocr delegate rule -- <file>` accepts a filename that starts with a dash.

## Findings

| # | Verdict | Reason | Commit |
|---|---|---|---|
| 1, 2 | REAL | When the chosen keeper can't be anchored, `keeperOf()` now picks an anchorable member instead (an anchor predicate is passed in from `consolidateStage`). | B, C |
| 3, 4 | REAL | `mayInline()` keeps groups made only of unverified claims in the summary. This applies both when the model chooses placement and to ids it left out. Floors still apply. | B |
| 5, 7 | REAL | Findings are deduplicated by fingerprint before ids are assigned, keeping the strongest. Self-merges can no longer happen. | B |
| 6, 8 | REAL | If a group has a deterministic member, it becomes the keeper, so the location dedupe in aggregate can't hide the AI keeper behind its merged member. | B |
| 9, 10 | REAL | `Placement.floor` is set at group level, including when the floor comes from a merged member. Under the `maxInline` cap, floor groups take slots first and are never demoted. | B |
| 11 | REAL (style) | The nested ternary is now explicit branches. | B |
| 12, 13 | REAL, not fixed | Rank is stored but `aggregate()` sorts without it. The sort is in `src/review/aggregate.ts`, outside my scope (see "Needs another area"). | — |
| 14, 15 | REAL | `norm()` no longer collapses whitespace inside a line. It only normalises CR/LF, indentation, trailing spaces and blank edge lines. | B |
| 16, 17 | REAL | No file is read unless the path has a read span that overlaps the cited lines. `readContained()` applies `contain()` (realpath) and the 2 MB limit, for both `checkQuotes` and `related`. | B |
| 18, 19 | REAL | A quote must match within its cited lines (±3) and inside what was read. `read_file` now records only the lines it actually returned after truncation. | A, B |
| 20, 21 | REAL | The hunter and verifier prompts now say "batches of reads" with no mention of scripts. The script how-to stays in `CODEMODE_HINT`, which is only added when code mode is on. | B |
| 22, 23 | REAL | `BB_HUNT_PARALLEL` must be an integer ≥ 1; anything else falls back to 4. | B |
| 24, 25 | REAL | `huntStage` passes the filtered area plan even when it has one area. `hunt()` uses those paths for the prompt and for validating findings. | B, C |
| 26, 27 | REAL | New `pool()` helper: after the first error no new job starts, and running jobs finish before the error is rethrown. Used by the hunter and the verifier. | A, B |
| 28, 29 | REAL | Every area, including a single one, gets its diff from `diffFor(paths)` (the delta). `diff` stays as an optional, unused field so `eval/funnel.ts` still compiles. | B |
| 30, 31 | REAL | `confirmed` now needs a checked quote from the finding's own file or a related one (`related()`). | B |
| 32, 33 | REAL | Findings carry `meta.areaId` (the area index), and the funnel's cap is keyed on it. | B, C |
| 34, 35 | REAL | The lead conversation id is memoized in the task (`lead:conv:<head>`) when created, so a rerun reuses it. | B |
| 36, 37 | REAL | A failed or unavailable reset now creates a fresh conversation. Fresh conversations get the ledger handoff in the turn itself. | B |
| 38, 39 | REAL, not fixed | `diffSummary` (git diff --stat) is built in `src/durable/tasks/review.ts` `runLead`, outside my scope. | — |
| 40, 41 | REAL | Lead turns report spend and outcome to admission inside the slot. Thrown errors are reported too. | B |
| 42, 43 | REAL | `reviewerInput`: files, atlas and ledger slice are in labeled `untrusted()` blocks. Hunter: area names, file lists and the other-areas list are untrusted. Lead: the handoff ledger, the digest and batch findings are untrusted. | B |
| 44, 45 | REAL | `pick()` still skips providers already tried, but uses their cooldowns when computing `retryAt`. | A |
| 46, 47 | REAL | The cooldown wait uses `timers/promises` `setTimeout` with `runtime.signal`. | A |
| 48, 49 | REAL | The memo key and requestId now include provider/model, so a rerun only reuses a conversation when admission picked the same route. | A |
| 50, 51 | REAL | `ReviewerStateDoc` (a conversation-scoped durable doc keyed by turn/requestId) stores findings, notes, reads, calls and the reported flag. Every submit tool writes it (read spans use deferred commits), and `runSubagent` and the lead restore it before submitting. Design (`submit_design`) and reply (`submit_reply`) are outside my scope. | A, B |
| 52 | REAL | A `done` result without a structured report is now `failed`. An explicit empty report still counts as clean. | A |
| 53, 54 | REAL | The error message now says the file is too large for `read_file` and suggests grep. | A |
| 55, 56 | REAL | ripgrep runs with `--hidden --no-ignore -g !.git`. The worktree is a fresh checkout, so it holds only tracked files. | A |
| 57 | REAL | `git ls-files -z` is parsed on NUL, so paths come back decoded. Output is still one path per line; a path containing a newline would be ambiguous (accepted). | A |
| 58, 59 | REAL | Any rejected finding means nothing is recorded: the tool returns an error without ending the turn, so the reviewer can resubmit. | A |
| 60, 61 | REAL | The rerun threshold counts claims whose cited lines were actually read with `read_file`. grep and list_files calls no longer count. | B |
| 62, 63 | REAL | The retry replaces the first attempt only if it answers at least as many ids and read at least as many cited locations. | B |
| 64, 65 | REAL | Duplicate ids are ignored. Any AI claim left without an answer becomes `unverified`. Deterministic linter claims keep their own standing. | B |
| 66, 67 | REAL | `confirmed` and `duplicate_of → confirmed` both need relevant checked evidence; otherwise the claim is `unverified`. | B |
| 68, 69 | REAL | The reach × impact severity is only applied to `confirmed` claims. | B |
| 70, 71 | REAL | Evidence is stored with the relevant quotes first, so `evidence[0]` is one that supports the verdict. | B |
| 72, 73 | REAL | The CLI resolves socket paths from `BB_DATA_DIR` only. `loadConfig` is no longer called at import. | D |
| 74, 75 | REAL | `parseReviewArgs` parses options and positionals together, rejects a missing value or an unknown flag, and requires exactly one PR argument. | D |
| 76, 77 | REAL | `runSubagent` sends every prompt to the dry-run sink, so the funnel and checks are covered. The legacy-only prompt capture was removed from pipeline.ts, since it would now duplicate. | A, C |
| 78 | REAL | `--out` must end in `.md` (any case), and the JSON path replaces that suffix, so it always differs. | D |
| 79, 80 | REAL | With `--json`, `BB_LOG_LEVEL=silent` is set before the logger loads, so stdout carries only the JSON. Errors still go to stderr. | D |
| 81, 82 | REAL | `path.resolve(l.dir)` is used for both rev-parse and `cloneUrl`. | D |
| 83, 84 | REAL | Dry runs no longer change `process.env`. Each run gets its own worktrees directory. Directories the run created are removed in `finally` (kept when `--state` is given, because resuming needs them). | D |
| 85, 86 | REAL | `--at` together with `--local` is rejected in both cli.ts and dryRun. | D |
| 87, 88 | REAL | `--at` must look like a SHA and must be an ancestor of the fetched PR head. | D |
| 89, 90 | REAL | With a custom clone URL, the dry-run proxy's `token()` returns `""`, so the gh token never goes to another host. | D |
| 91, 92 | REAL | The dry-run proxy exposes only a list of read methods. Any other property (writes, `octokit`) throws. | D |
| 93, 94 | REAL | Everything after `openHarness` is in try/finally, so the harness always closes. | D |
| 95 | REAL, not fixed | Cooldowns live in process memory. Keeping them across restarts needs a session doc written from the server and admission wiring (server.ts). Deferred; see notes. | — |
| 96 | PARTIAL | Fixed: midnight rollover now also applies when spend is reported, failed calls' spend is counted, and lead spend is counted. Not fixed: atomic reservation and a durable daily balance, which need a design decision (see notes). | A, B |
| 97 | DUPLICATE of 45 | | A |
| 98 | REAL | `pick()` checks `models.getModel(provider, modelId)` and reports a missing model separately from missing auth. | A |
| 99 | PARTIAL | Lead fixed (B). Design and reply are outside my scope. `with()` now throws `ProviderCooling` (a subclass of `RetryLater`) if the circuit opened while queued, so those callers at least won't call a provider whose circuit is open. | A, B |
| 100 | DUPLICATE of 49 | The route-keyed memo binds each conversation to the provider/model that was admitted. | A |
| 101, 103 | REAL | `with()` checks the signal before queueing and before running, removes a cancelled waiter from the queue, and detaches its listener once woken. | A |
| 102 | REAL | `with()` rechecks the cooldown at dispatch (throws `ProviderCooling`, which `runSubagent` handles by picking again). Subagent outcomes are reported before the slot is released. | A |
| 104 | PARTIAL | A "retry-after N[s/ms]" hint in the provider message now sets `resetAt` (capped at 24h). Structured reset metadata from pi-ai isn't available through `sub.wait()`. | A |
| 105 | REAL | The cooldown only moves later. Its reason updates together with the deadline. | A |
| 106 | REAL | Credentials are loaded through an open handle; the file is refused if group/other bits are set or it is owned by another uid. The error suggests `chmod 600` and contains no credential contents. | D |
| 107 | REAL | If writing, syncing, closing or renaming fails, the temp file is removed and the original error is rethrown. | D |
| 108 | REAL | If writing the lock token fails, the handle is closed, the lock removed, and the error rethrown. | D |
| 109, 110, 111 | REAL | The lock holder refreshes the mtime every 5s. Taking over a stale lock and releasing one both rename the lock to a unique name first, check it, and put back with `link()` (which never overwrites) a lock that turns out not to be theirs. | D |
| 112 | REAL (doc) | The docs were stale: design and OCR are both on Sol 6.2. I updated the doc comment, removed the unused `ASTRA` chain (`ASTRA_ID` stays for the catalog), and noted that both roles are subscription-only. I did not restore Astra. | D |
| 113 | REAL | `BB_OCR_EFFORT` and `BB_DESIGN_EFFORT` are validated at startup. | D |
| 114 | REAL | The unused `roleFor` was removed. The `Tier` alias stays. | D |
| 115 | NOT A BUG | Snapshot artefact: `vendor/pi-claude-code/{src,tsconfig.json,COMMIT}` exist in the repo; the reviewed snapshot excluded `vendor/`. | — |
| 116 | REAL | The provider is loaded only if `dist/provider.js` exists. Import or constructor errors now propagate; a missing build is reported on stderr. | D |
| 117 | REAL | `fileWeights` parses `--numstat -z`, taking the new path from rename records. | C |
| 118 | REAL | Zero-weight paths stay in the plan at weight 1 (used for sizing only). | C |
| 119, 120 | REAL | Packing enforces `maxAreas`: at the cap, the smallest area grows instead of adding a new one. | C |
| 121 | REAL | Sections split only at the start of the diff or right after a LF. | C |
| 122 | REAL | Selection tracks section indices. Paths come from the `+++`/`---` lines and C-quoted paths are unquoted. | C |
| 123 | REAL | The omitted-file list stays inside the reserved 5% (at least 500 characters), one name per line, with a count for the rest. Callers keep the full list in `.omitted`. | C |
| 124 | REAL, partially addressed | The notice now says deleted files can't be read at head. A real fix needs a new read-only tool for base blobs or the omitted patch (in tools.ts; a feature, so I left it). | C |
| 125 | REAL, not fixed | Native OCR runs as the app's user with its HOME, and OCR needs HOME for its Codex auth. Isolating it needs a sandbox or separate user at the deployment level. See "Needs another area". | — |
| 126 | DUPLICATE of 25 / 29 | | B, C |
| 127 | REAL | Verifier chunk keys and the consolidator key now include a digest of the exact ordered fingerprints. Tool payloads and read spans are persisted (see 50). | A, B |
| 128 | REAL | Unanswered claims become `unverified` (64). The consolidator can no longer place unverified claims inline (3). | B |
| 129 | REAL | A refuted OCR claim no longer absorbs a nearby hunter finding. | C |
| 130 | DUPLICATE of 33 | | B, C |
| 131 | REAL | `ranOrigins` includes OCR and hunter only when their status is `done`, not `partial`. Partial status is still reported in `detail`. | C |
| 132 | REAL, not fixed | `funnelSummary` is called from `src/durable/tasks/review.ts` with every finding. Suppressed or waived ledger entries need to be filtered there. | — |
| 133 | REAL | The refutation quote passes through `redactSecrets()` before truncation. I kept the excerpt, since it is the evidence; see notes. | C |
| 134, 135 | REAL | `ocrReview` takes `signal`. It is passed to `exec` for both `session list` and `review`, and `ocrStage` forwards `runtime.signal`. | C |
| 136, 137 | REAL | Valid JSON of the wrong shape returns a controlled failure. Comments with bad paths or line numbers are dropped. | C |
| 138, 139 | REAL | Quota is detected from stdout or stderr even when the output isn't valid JSON. `ocrStage` turns a quota result into a durable `RetryLater` (30 min, at most 6 times, memoized), then proceeds with what it has. | C |
| 140 | REAL | `--` now goes before the file arguments. I checked the pinned `ocr delegate rule` with a file named `-dash.ts`: without `--` it errors with "unknown shorthand flag". | C |
| 141 | REAL | The preview and rule JSON are checked for shape; a bad shape throws inside `ocrPlan`, where the caller already handles errors. | C |
| 142 | PARTIAL | `prepare()` now rethrows fetch errors through `redactSecrets()` (the header pattern is covered). The root cause is argv in `src/git/workspace.ts`; reply.ts also fetches without redaction. | C |
| 143 | REAL | `changedPaths` and the incremental delta come from `git diff -z --name-status -M`; `AnchorMap` is still used for publishing. | C |
| 144 | REAL | `prepare()` throws if `defaultBranch` is unknown. For stacked PRs, the config SHA comes from `rev-parse --verify refs/bb/base/<default>^{commit}`, with no fallback to the merge base. | C |
| 145 | REAL, partially fixed | `scan(p, scratch, signal?)` now forwards the signal to `ScanContext`. The caller in review.ts still has to pass `runtime.signal`. | C |
| 146 | REAL | The legacy prompt now asks reviewers to repeat still-present findings, since ledger publishing dedupes them. | B |
| 147 | DUPLICATE of 42 | | B |
| 148 | REAL | The unused `config` binding and `void config` were removed. | C |
| 149 | DUPLICATE of 50 / 52 | | A |

## Needs another area

1. **`src/review/aggregate.ts`** (#12, #13): in the `fresh.sort` comparator, after determinism and severity, add `(Number(a.finding.meta?.rank ?? 999) - Number(b.finding.meta?.rank ?? 999))` so the consolidator's ranking orders inline comments. Optionally (#8), skip `placement === "merged"` findings in the `byLoc` loop as a second guard. The real fix, preferring a deterministic keeper, is already in consolidate.ts.
2. **`src/durable/tasks/review.ts` `runLead`** (#38, #39): replace `git diff --stat` with a bounded delta diff, e.g. `fitDiff(await prDiff(p.mirror, p.deltaFrom, p.headSha), 120_000).text`.
3. **`src/durable/tasks/review.ts` scan phase** (#145): call `scan(w.prepared, scratchFor(...), runtime.signal)`. `runScanners` in `src/scanners/registry.ts` should also stop retrying once the signal is aborted.
4. **`src/durable/tasks/review.ts` publish** (#132): before `funnelSummary(allFindings, …)`, drop findings whose ledger entry is `suppressed` or `waived` (`ledger[fingerprint(f)]?.status`).
5. **`src/checks/design/task.ts` and `src/durable/tasks/reply-tools.ts` / `reply.ts`** (#50, #99): their submit tools keep results only in memory (`designBindings`, `sinks`). Call `persistBinding(api, context)` from `src/agents/tools.ts` (they already `bindReviewer`; store the payload in `bindingOf(id).notes` and set `reported`), then call `restoreBinding(runtime, convId, binding, requestId, context)` before submitting. Also add `admission.report(...)` inside their `admission.with` callbacks, as `runSubagent` and the lead now do.
6. **`src/git/workspace.ts` `git()`** (#142): pass the auth header outside argv, e.g. env `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.extraHeader`, `GIT_CONFIG_VALUE_0=Authorization: Basic …`, and wrap errors with `redactSecrets`. This also covers the reply.ts fetch.
7. **Deployment (`Dockerfile` / `deploy/`)** (#125): run `ocr` under a separate user or sandbox (bubblewrap/nsjail), with read-only access to the worktree and a HOME holding only OCR's auth, so a symlink can't reach app credentials or other checkouts.
8. **`src/server.ts`** (#95, and #96 if wanted): persist cooldowns and the daily spend in a session doc that `Admission` loads at boot and writes on `report()`.

## Notes and uncertainties

- **Durable reviewer state:** `ReviewerStateDoc` is a conversation-scoped, `latest`/`initial` doc. Read spans are persisted with `deferred` commits (allowed by pi-durable for such docs once they exist; the first write is immediate). Final submits are immediate. I had no runtime test of the rerun path (no AI calls allowed); it is checked statically against pi-durable 1.5.2's types and sources.
- **Changed memo keys:** subagent memo keys and requestIds now include the route, and verifier/consolidator keys include an input digest. Reviews in flight when this deploys will start new conversations once rather than reuse old ones.
- **`ProviderCooling` extends `RetryLater`:** a lead, design or reply call that queued while the circuit opened now throws a `RetryLater`. The review phases turn that into a durable sleep. `reply.ts` treats it as a failure, as it does any error.
- **#144 fail-closed:** `prepare()` now throws when `defaultBranch` is missing. `OctokitPort.pull` sets it from `base.repo.default_branch`, which GitHub always returns, and the local dry run sets `main`. Any other `GitHubPort` that omits it will fail preparation.
- **#133:** I redacted the quote instead of dropping it. The refutation excerpt is how users see why a claim was refuted.
- **#96:** a durable, atomic spend reservation is a design change (how much to reserve per launch, where the balance lives). Only the concrete accounting gaps are fixed.
- **Admission accounting:** `report()` now counts spend on failure too. `runSubagent` passes the conversation's cumulative usage on each attempt, and each attempt has its own conversation, so nothing is double-counted.
- **Hunter area cap:** `hunt()` no longer falls back to all `changedPaths` when a plan exists. If every path was excluded, the plan is empty and the hunter reports `skipped`. Before, it reviewed excluded files.
