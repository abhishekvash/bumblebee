# Bumblebee dry run: local/bumblebee#1

## Inline comments (24)

### `Dockerfile:80`

🟠 **Clean-checkout build fails: pnpm-lock.yaml and vendor/pi-claude-code are not committed**

The tracked tree has neither `pnpm-lock.yaml` nor `vendor/pi-claude-code`. Both Docker dependency stages `COPY pnpm-lock.yaml` and install with `--frozen-lockfile`, so `docker build` fails at that COPY. The `deps` stage also runs `COPY vendor ./vendor` and compiles the vendored provider, and `pnpm build:vendor` (documented in docs/setup.md) fails at `tsc -p`. Typechecking also fails, because `src/models/index.ts` dynamically imports `../../vendor/pi-claude-code/dist/provider.js`. Fix: commit the lockfile and the pinned vendor source (or fetch the vendor source at a pinned revision), then smoke-test a clean build.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `a22661a0b60987de` · reply to discuss or mark false positive</sub>

---

### `src/scanners/osv.ts:87`

🟠 **rules/osv-probe is missing, so every OSV DB refresh fails and dependency scans fail closed**

The server passes `join(ROOT, "rules/osv-probe")` as the refresh scan target and as the child's cwd. The repository has only `rules/opengrep/bumblebee-blocking.yml`, so the Dockerfile's `COPY rules ./rules` ships no probe. The child fails to spawn with ENOENT on its cwd, so no snapshot is ever published. Every OSV scan then returns `infra_unavailable`, and on a fresh deployment every PR that touches a manifest fails closed. Fix: add probe manifests for each entry in PROBE_ECOSYSTEMS, plus a test that a refresh publishes `current`.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `d316c595f375f0de` · reply to discuss or mark false positive</sub>

---

### `src/config/env.ts:15`

🟠 **`review --json` crashes: BB_LOG_LEVEL=silent fails config validation**

The CLI sets `BB_LOG_LEVEL=silent` for `--json`. `dryRun()` then calls `loadConfig` with the full process.env, and the zod enum only accepts trace|debug|info|warn|error, so parsing throws and no JSON is printed. Add "silent" (and "fatal") to the enum, since pino accepts both.

```suggestion
BB_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
```

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `525216df3c64005f` · reply to discuss or mark false positive</sub>

---

### `src/review/pipeline.ts:123`

🟠 **Non-stacked PRs read gate config from a stale merge base**

For a non-stacked PR, `configSha` is the merge base. A PR branched before a blocking scanner or check was added to the target branch keeps getting evaluated under the old config, and can get a passing gate without that check ever running. Read the policy from the current target-branch tip (`refs/bb/base/<baseRef>`, or the default branch for stacked PRs), and use the merge base only for diffing and baselines.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `8ab757a6d322af0f` · reply to discuss or mark false positive</sub>

---

### `src/config/repo-config.ts:127`

🟠 **An invalid config falls back to defaults, re-enabling AI despite `ai: false`**

When schema validation fails on any field, `config` keeps `RepoConfigSchema.parse({})`, where `ai` defaults to `true`. A repo that opted out with `ai: false` but has one bad field (for example `maxInline: "15"`) has its PR code sent to model providers. The `exclude` list and scanner opt-outs are dropped the same way. When a config file exists but is invalid, fail closed: disable AI and report the error, or keep the fields that did validate.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `cf98bb2da3fe61c3` · reply to discuss or mark false positive</sub>

---

### `src/durable/tasks/reply.ts:103`

🟠 **Reply answers are posted to GitHub without secret redaction**

`say()` posts `body` verbatim through `replyToComment`/`createIssueComment`. The body can contain the model's answer, which may quote a credential it read from a file in the worktree, and on issue comments it also quotes the asker's text. Every other publisher (outbox, render, learnings) runs `redactSecrets` first. Apply `redactSecrets` to the full outgoing text in `say()` before appending the run marker.

Also in this hunk (1):
- L134: Waive command can mutate prototype keys like `__proto__` in the ledger

<sub>AI review (Sol + Opus agree) · `ocr.security` · fp `1150396964f3d647` `bf8b36b3bf239ddb` · reply to discuss or mark false positive</sub>

---

### `src/review/redact.ts:17`

🟠 **Secret redaction misses token-only URL userinfo and npm tokens**

`redact.ts` has two gaps. The URL pattern matches only `user:password@`, so a URL whose only userinfo is a token (`https://TOKEN@host`) is published unredacted. PATTERNS also has no rule for npm access tokens (`npm_` followed by 36 alphanumerics). Fix: redact the whole userinfo before `@` while keeping the scheme and host, add `/\bnpm_[A-Za-z0-9]{36}\b/g`, and add regression tests for both.

```suggestion
/(https?:\/\/)[^@\s/]+(@)/g
```

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `ea7b6f57d160a834` · reply to discuss or mark false positive</sub>

---

### `src/scanners/osv.ts:127`

🟠 **PR scans use --offline-vulnerabilities only; dependency resolution can still go online**

`--offline-vulnerabilities` only makes the vulnerability lookup local. osv-scanner v2 still resolves transitive dependencies for manifests such as pom.xml over the network (Maven Central or deps.dev) unless resolution is turned off. The comment in the scanner says the dependency list must never be sent out, but private package coordinates from untrusted PR manifests can still reach external registries. Fix: use `--offline` (or add `--no-resolve`) in scanTree, and keep network access only for the refresh path.

Also in this hunk (1):
- L152: Exit 0/1 OSV reports skip extraction-failure and shape validation

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `5e768e0ba8a471e8` `a116b938fcde0977` · reply to discuss or mark false positive</sub>

---

### `src/admin/socket.ts:55`

🟠 **The PID-file instance lock races and misjudges PIDs, so two servers can open the same SQLite DB**

`openSync(path, "wx")` creates the lock file before the PID is written, so a contender in that window reads an empty file (pid 0). It treats the lock as stale and deletes it. The liveness check also runs in the contender's PID namespace, so containers sharing the volume can misjudge a live holder. Fix: hold an OS advisory lock (flock) on a stable file for the life of the process.

Also in this hunk (1):
- L106: Idle timeout drops connections while a long admin request runs

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `2c14705698c2c78c` `40249d02d9c42908` · reply to discuss or mark false positive</sub>

---

### `src/github/webhooks.ts:161`

🟠 **The draft neutral check shares the 'Bumblebee' name with the gate, and reconcile publishes it unfenced**

Draft placeholders use the same check name as the review gate. The webhook path checks its fence before the GitHub calls. If the PR is marked ready while those calls are in flight, a neutral run can land on the same SHA after the real review's run. The reconciler's `runEffect` in server.ts has neither the fence nor the per-PR lock. Fix: give the draft placeholder its own check name, and route both callers through the fenced, locked `draftCheck`.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `fed608448c22377f` · reply to discuss or mark false positive</sub>

---

### `src/github/learnings.ts:85`

🟠 **Stale-SHA force reset can discard a concurrent learning commit**

The closed-PR check compares against a branch SHA read earlier, then force-resets `bumblebee/learnings` to base with `force: true`. If another reply task in the same repo appends a lesson between that read and the PATCH, the reset wipes its commit. That task then finds no open PR, PR creation fails with 422 (no diff), and it reports the default-branch file URL while the lesson is gone. Make the reset conditional on the observed SHA (for example, by using a compare-and-swap via the Git data API), or serialize proposals per repo.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `700d25ac1bb8d682` · reply to discuss or mark false positive</sub>

---

### `src/review/ocr-review.ts:50`

🟠 **Compose deployment loses OCR login/sessions on container recreation**

`ocrEnv` sets HOME for OCR only when BB_OCR_HOME is set. Neither the Dockerfile nor docker-compose.yml sets it, and only `/data` is a volume. So OCR's `~/.opencodereview` (login, provider config, sessions) ends up in `/home/bumblebee`, inside the container's writable layer. Recreating the container (rebuild, image update, compose config change) wipes the OCR login and the resumable sessions. Fix: set `BB_OCR_HOME=/data/ocr-home` in the Dockerfile ENV or the compose environment, or default to a path under BB_DATA_DIR.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `0c40c406c73ec79a` · reply to discuss or mark false positive</sub>

---

### `src/atlas/store.ts:4`

🟠 **`@bumblebee atlas` always replies 'no page' because readPage is a stub**

The live `atlas` command in reply.ts calls `readPage`, which always returns undefined. The command therefore always replies "No atlas page … yet". The router also pushes to `pendingMerges` on every merge, but nothing ever drains that list, so it grows without bound. Either disable the command and stop enqueueing merges until the builder exists, or implement page generation and loading.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `c391b0b2eaca258b` · reply to discuss or mark false positive</sub>

---

### `src/agents/subagent.ts:86`

🟠 **Replay after RetryLater reuses settled failed request and reopens cooldown**

After a failure (e.g. rate_limit/billing) opens a long cooldown, `pick` returns unavailable with `retryAt`, and the code throws `RetryLater`. When the phase reruns, `attempt` starts at 0 again, so the same route gives the same memoKey/requestId. `submit` with that idempotent requestId returns the old settled failure without calling the model. `admission.report` then classifies the old message again and opens a fresh cooldown, which can loop forever. Fix: persist which attempts settled as retryable failures (or add a per-rerun nonce to the requestId) so only interrupted or successful requests are replayed.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `fd4201a648faa2dc` · reply to discuss or mark false positive</sub>

---

### `package.json:12`

🟠 **spike:durable and check scripts reference a missing spikes directory**

No `spikes/` directory is tracked in the repository, so `pnpm spike:durable` fails. `pnpm check` also passes `spikes` to biome, which can error on the missing path. Either add the spikes or remove the script and the `spikes` argument.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `38e577e9cb51adcc` · reply to discuss or mark false positive</sub>

---

### `src/checks/design/jev.py:661`

🟠 **Absolute --exclude/--root paths never match repo-relative filenames**

`iter_source_files` resolves absolute roots correctly through `inside()`, but `is_excluded` compares the repo-relative `rel` with the raw exclude strings. An absolute `--exclude` therefore never matches, and excluded files go to Jev or jgrep. In the ck path, `under_roots` compares repo-relative hit paths with absolute roots and drops every hit. Fix: normalise roots and excludes to repo-relative paths in `run_search`, for example by running each through `inside()` and then `relative_to(repo)`.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `f5d8db1a1930a265` · reply to discuss or mark false positive</sub>

---

### `src/dryrun.ts:166`

🟠 **Resume ignores --no-ai and --at changes**

When `--state` holds an unfinished task, dryRun waits on it and returns early, so `review()` never runs. `--no-ai` only takes effect through `authorIsBot` in the new route snapshot, so a resumed AI-enabled task keeps its persisted `aiEnabled: true` and still sends source to models. A different `--at` also skips the ancestry check and reviews the old head. Store the run options with the state and refuse to resume on a mismatch.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `01579fcafa507b9b` · reply to discuss or mark false positive</sub>

---

### `src/server.ts:157`

🟡 **OSV freshness check reads a marker the refresh never writes, so every reconcile pass re-downloads the DB**

`refreshOsvDb` writes `.bb-refreshed` inside `snapshots/<time>` and publishes it through the `current` symlink. The reconcile hook instead stats `osv-db/.bb-refreshed`, which only exists in pre-snapshot caches. On a fresh deployment the stamp is always 0, so every reconcile pass starts another full offline-DB download (up to 30 minutes each). Fix: stat `join(osv.dbDir, "current", ".bb-refreshed")` first (statSync follows symlinks) and fall back to the root marker, as `currentSnapshot` in osv.ts does.

Also in this hunk (1):
- L326: Metadata edit after a missed push hides the unreviewed head from reconcile

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `417f45b81a4646b9` `8c8a0f49c7a66529` · reply to discuss or mark false positive</sub>

---

### `src/config/repo-config.ts:161`

🟡 **Blocking check with missing rule file is silently dropped from gate**

When a `blocking: true, llm: false` check names a rule file that isn't on base, `loadBaseConfig` records only a config error and `continue`s, so the check never reaches `runChecks`. The missing-rule fallback in `runChecks` would have called `fail()` and added it to `failedBlocking`, but it never runs. `computeGate` only looks at `failedChecks` and never sees `configErrors`, so the gate can pass even though a required rule never ran. Keep the definition in `checks` (without `ruleYaml`) so `runChecks` can fail it, or carry these errors into the gate as incomplete.

```suggestion
Replace the `continue` with pushing the check without `ruleYaml`, so `runChecks` reports it as a failed blocking check.
```

Also in this hunk (1):
- L199: Brace alternatives skip glob translation, mis-matching or throwing

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `5bdd745874525cd3` `b7973daa3a06832e` · reply to discuss or mark false positive</sub>

---

### `src/models/admission.ts:182`

🟡 **Rejected woken waiter never hands its wakeup to the next queued call**

When a slot frees, `finally` wakes exactly one waiter. If that waiter then throws at `throwIfAborted()` or the `ProviderCooling` check, it never takes the slot, so it never reaches the `finally` that wakes the next waiter. Example: cap 2, two calls in flight, five queued, and one call opens a rate-limit circuit. Each finishing call wakes one waiter, that waiter throws, and the remaining waiters sleep forever with free slots, which stalls the phase (`pool` waits for every running item). Fix: before throwing after a wake, call `s.waiters.shift()?.()`. Or, when the circuit opens, wake all waiters so each one re-checks it.

```suggestion
if (signal?.aborted || s.coolUntil > Date.now()) { s.waiters.shift()?.(); signal?.throwIfAborted(); throw new ProviderCooling(...); }
```

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `b12b639ad37f1b44` · reply to discuss or mark false positive</sub>

---

### `src/durable/tasks/review.ts:742`

🟡 **checkRunIdFor looks up the wrong outbox key and external ID**

The Publisher stores the outbox doc under `${runKey}@${runId}` and creates the check with external_id `${runKey}:${runId}`. `checkRunIdFor` snapshots `runKeyFor(...)` and calls findCheckRun with `runKeyFor(...)`, without either suffix, so neither lookup ever matches. If prepare fails or aborts after the check is created but before WorkDoc saves its ID, guarded/abort cleanup can't find the check and leaves it in_progress. The fix is to build both keys in one shared helper used by Publisher and cleanup.

Also in this hunk (1):
- L677: lastReviewedSha advances even when the AI review failed

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `31e33642fef09d89` `1d8cb100a8b17871` · reply to discuss or mark false positive</sub>

---

### `src/review/aggregate.ts:201`

🟡 **Grouped AI thread reply suppresses only the first fingerprint, then resolves it all**

Non-deterministic findings with the same origin, rule, file and hunk are put into one comment, and every fingerprint goes into its footer. The reply task reads only `parseFps(root.body)[0]`. On an agreed false-positive it suppresses that one entry and resolves the whole thread, so the other findings in the group stay open but their thread is closed. A false-positive argument about the second item also suppresses the first. Fix: post one thread per AI finding, or have replies pick the matching fingerprint and resolve the thread only when every member is closed.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `8848b460b1c28c22` · reply to discuss or mark false positive</sub>

---

### `src/github/events.ts:212`

🟡 **Inline review-comment commands get reactions on the wrong endpoint**

`normalize` sets `source: "review"` for inline commands. The router still hardcodes `on: "issue"` for the `eyes` reaction, though, and `PendingAsk` has no source field, so the refused-waiver `-1` in reply.ts also targets the issue-comment endpoint. For an inline comment ID, those reaction calls fail (the error is swallowed) or land on the wrong comment. Carry `source` into the react effect (`on: event.source ?? "issue"`) and into `PendingAsk`, then use it in reply.ts.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `b99e8e35419d271a` · reply to discuss or mark false positive</sub>

---

### `src/agents/verify.ts:335`

🟡 **Omitted verifier suggestion falls back to the original OCR suggestion**

The verifier is told to keep a suggestion only when it is small and certainly correct, so leaving it out means "drop it". But `suggestion` is stored only when it is defined, and `applyFunnel` falls back to `f.suggestion`. The OCR patch the verifier rejected is then rendered as an applyable GitHub suggestion. For confirmed claims, treat an omitted suggestion as clearing it, for example by storing `suggestion: raw.suggestion ?? ""`.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `9717b93e32a98967` · reply to discuss or mark false positive</sub>

---

## Sticky summary comment

<!-- bb:summary -->
## 🐝 Bumblebee review

**Gate: ✅ success** · head `5a32af3` · policy `2026-11-21.1`

### Security scanners
| scanner | result | findings | time |
|---|---|---|---|
| betterleaks | ✅ ok | 0 | 0.2s |
| opengrep | ✅ ok | 0 | 0.6s |
| ruff | ✅ ok | 9 | 0.1s |
| hadolint | ✅ ok | 11 | 0.3s |
| fallow | ✅ ok | 198 | 1.3s |

### AI review
3 reviewer(s), 302 finding(s)
Large PR: reviewed in 8 areas (`src` 9 files ~1845 lines, `src/index + src/log.ts + src/main.ts + 3 more` 12 files ~1860 lines, `src` 9 files ~1818 lines, `src/admin + src/agents + docs/checks.md + 2 more` 12 files ~1793 lines, `src/github + src/index + rules/opengrep` 8 files ~1743 lines, `src` 6 files ~1580 lines, `src/checks + .dockerignore + .env.example + 7 more` 13 files ~1687 lines, `src` 17 files ~2583 lines).
Opus checked 311 claim(s) from OCR, checks and linters against the code: 255 confirmed, 39 unverified, 16 refuted with quotes.
Opus independent review (8 areas): 29 finding(s), 14 also reported by OCR.
266 duplicate finding(s) merged across reviewers.

<details><summary>Worth a look (234)</summary>

- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:566` · scanner:ruff · unverified
- **hadolint advisories (DL3008 unpinned apt, DL4006 pipefail, DL3066 non-numeric user)** · `Dockerfile:95` · scanner:hadolint · reported, low
- **fallow complexity/duplication advisories (highest: publish 96, aggregate 91, renderSummary 55)** · `src/durable/tasks/review.ts:472` · scanner:fallow · reported, low
- **duplication** · `src/durable/tasks/reply.ts:56` · scanner:fallow · reported, low
- **duplication** · `src/durable/tasks/reply.ts:69` · scanner:fallow · reported, low
- **Scanners and agent tools run as the server UID that can read secrets** · `Dockerfile:121` · ai:ocr · confirmed, medium
- **No cap on concurrent unauthenticated webhook bodies buffered in memory** · `deploy/Caddyfile:21` · ai:ocr · confirmed, low
- **.dockerignore secret patterns match only at the context root** · `.dockerignore:4` · ai:ocr · confirmed, medium
- **Global npm install pins only top-level versions, not transitive deps** · `Dockerfile:100` · ai:ocr · confirmed, low
- **This only excludes the context-root `node_modules`.** · `.dockerignore:1` · ai:ocr · unverified
- **Separate python3 apt layer fetches package indexes a second time** · `Dockerfile:102` · ai:ocr · confirmed, medium
- **Caddy 25MB limit is smaller than the app's 25 MiB limit** · `deploy/Caddyfile:19` · ai:ocr · confirmed, low
- **Caddy's upstream keep-alive outlives Node's 5s keepAliveTimeout** · `deploy/Caddyfile:21` · ai:ocr · confirmed, medium
- **--state opens SQLite store without instance lock or identity check** · `src/dryrun.ts:160` · ai:ocr · confirmed, medium
- **Dry run shares the live mirror when BB_DATA_DIR is set** · `src/dryrun.ts:153` · ai:ocr · confirmed, low
- **Dry-run temp dirs leak with --state and on setup failure** · `src/dryrun.ts:174` · ai:ocr · confirmed, medium
- **Local mode fetches refs/pull/<N>/head but resolves refs/pull/1/head** · `src/dryrun.ts:102` · ai:ocr · confirmed, medium
- **Log redaction skips strings nested in arrays and objects** · `src/log.ts:17` · ai:ocr · confirmed, medium
- **This prints raw error text from the login/admin sockets and GitHub client, bypassing the credential redaction used for server diagnostics.** · `src/cli.ts:155` · ai:ocr · unverified
- **Env validation in imported modules throws before the startup handler** · `src/main.ts:3` · ai:ocr · confirmed, low
- **A lost draft neutral check is never retried or recreated** · `src/server.ts:327` · ai:ocr · confirmed, medium
- **Nested ternaries violate the review checklist (server.ts, admission.ts, jev.ts, render.ts)** · `src/server.ts:345` · ai:ocr · unverified
- **Installation listing failure skips worktree prune and OSV refresh** · `src/server.ts:147` · ai:ocr · confirmed, medium
- **Reconcile can re-close an already-closed PR, duplicating pendingMerges** · `src/server.ts:379` · ai:ocr · confirmed, medium
- **Login `ask` ignores the cancel signal, so a stale readline question takes the next answer** · `src/cli.ts:73` · ai:ocr · confirmed, medium
- **With `--show-prompt`, this JSON companion contains full, unredacted prompts, including private diffs and any credentials in them.** · `src/cli.ts:124` · ai:ocr · unverified
- **Empty BB_COMMAND makes every comment an addressed command** · `src/config/env.ts:29` · ai:ocr · confirmed, low
- **Duplicate check names collide on the result memo key** · `src/config/repo-config.ts:163` · ai:ocr · confirmed, low
- **`models.review` config option is accepted but never used** · `src/config/repo-config.ts:23` · ai:ocr · confirmed, medium
- **Credential-store lock can lose updates (moves the lock aside before checking ownership; heartbeat staleness)** · `src/models/credential-store.ts:155` · ai:ocr · confirmed, medium
- **Response serialization failure becomes an unhandled rejection** · `src/admin/socket.ts:116` · ai:ocr · confirmed, low
- **Frame size cap misses complete lines and counts UTF-16 units** · `src/admin/socket.ts:95` · ai:ocr · confirmed, medium
- **Daily API budget is incomplete: checked only at pick, kept only in memory, and design/reply turns never call admission.report** · `src/models/admission.ts:147` · ai:ocr · confirmed, medium
- **Successful login doesn't clear Admission's auth cache or cooldown** · `src/admin/login.ts:90` · ai:ocr · confirmed, medium
- **retryAfterHint fails to parse compound '2m10s' durations** · `src/models/admission.ts:32` · ai:ocr · confirmed, medium
- **Model docs claim design review is subscription-only despite paid override** · `src/models/index.ts:8` · ai:ocr · confirmed, low
- **`llm: false` without a rule silently becomes a non-blocking LLM check** · `src/config/repo-config.ts:43` · ai:ocr · confirmed, medium
- **Kill switch fails open on values like `TRUE` or `yes`** · `src/config/env.ts:23` · ai:ocr · confirmed, low
- **Reconcile picks incremental `push` when the base also changed** · `src/server.ts:353` · ai:ocr · confirmed, medium
- **Resumed --state run loses captured review output** · `src/dryrun.ts:141` · ai:ocr · confirmed, medium
- **PR-controlled text printed raw to the terminal, so escape sequences take effect** · `src/cli.ts:140` · ai:ocr · confirmed, medium
- **Dry-run review exits 0 even when the task outcome is failed** · `src/cli.ts:126` · ai:ocr · confirmed, medium
- **Setup docs omit the separate OCR auth needed by the default funnel** · `src/admin/login.ts:63` · ai:ocr · confirmed, medium
- **Atomic rename replaces a symlinked credentials file instead of its target** · `src/models/credential-store.ts:98` · ai:ocr · confirmed, low
- **Containment does not restrict reads to the reviewed commit.** · `src/agents/tools.ts:167` · ai:ocr · unverified
- **Hunter and design prompts put PR-controlled filenames and area names outside untrusted()** · `src/agents/hunt.ts:213` · ai:ocr · confirmed, medium
- **Reviewer binding leaks when restoreBinding (or the prompt sink) throws before the try/finally** · `src/agents/subagent.ts:115` · ai:ocr · confirmed, low
- **Lead continuation turns omit the current ledger statuses** · `src/agents/lead.ts:189` · ai:ocr · confirmed, medium
- **An over-long first line is recorded as fully read but clipped** · `src/agents/tools.ts:180` · ai:ocr · confirmed, low
- **Unverified keeper is posted inline because a verified member qualifies** · `src/agents/consolidate.ts:244` · ai:ocr · confirmed, medium
- **Original attempt usage counted twice when retry loses comparison** · `src/agents/verify.ts:275` · ai:ocr · confirmed, low
- **Duplicate verdict promoted to confirmed without checking its target** · `src/agents/verify.ts:317` · ai:ocr · confirmed, medium
- **Hunter findings accept nonpositive line numbers and any area's paths** · `src/agents/hunt.ts:253` · ai:ocr · confirmed, low
- **Filtering disabled providers before indexing hides API-key fallback flag** · `src/models/admission.ts:125` · ai:ocr · confirmed, low
- **Parsed credential file is not validated as an object map** · `src/models/credential-store.ts:81` · ai:ocr · confirmed, low
- **Overload replies ignore backpressure and can grow the write buffer** · `src/admin/socket.ts:109` · ai:ocr · confirmed, low
- **A malformed error field can leave the callAdmin promise pending** · `src/admin/socket.ts:176` · ai:ocr · confirmed, low
- **The login CLI has no deadline of its own.** · `src/admin/login.ts:114` · ai:ocr · unverified
- **Unused `Tier` type alias duplicates `Role`** · `src/models/index.ts:78` · ai:ocr · confirmed, low
- **maxInline cap counts unanchorable keepers that end up in the summary** · `src/agents/consolidate.ts:278` · ai:ocr · confirmed, low
- **Empty hunter ledger still counts as a complete re-review** · `src/agents/hunt.ts:245` · ai:ocr · confirmed, low
- **The cited-location read check only decides whether to retry the chunk; it never gates individual verdicts.** · `src/agents/verify.ts:311` · ai:ocr · unverified
- **Chunk memo key ignores claim lines and body, reusing stale verdicts** · `src/agents/verify.ts:244` · ai:ocr · confirmed, low
- **Verifier severity overrides configured team-check severity** · `src/agents/verify.ts:325` · ai:ocr · confirmed, medium
- **Transient errors never retry the same provider** · `src/agents/subagent.ts:174` · ai:ocr · confirmed, medium
- **Replayed completed request re-charges its usage to the daily budget** · `src/agents/subagent.ts:132` · ai:ocr · confirmed, medium
- **Repository text returned by these tools is sent to the model as raw text, while the reviewer prompts explicitly identify `<untrusted>` bl…** · `src/agents/tools.ts:156` · ai:ocr · unverified
- **list_files passes the directory to git as a pathspec, not a literal path** · `src/agents/tools.ts:244` · ai:ocr · confirmed, low
- **A keeper can already be suppressed or waived in the PR ledger.** · `src/agents/consolidate.ts:244` · ai:ocr · unverified
- **related() rejects short-stem imports like ./db, downgrading valid evidence** · `src/agents/evidence.ts:82` · ai:ocr · confirmed, medium
- **Hunter is told to check commit messages it never receives** · `src/agents/hunt.ts:217` · ai:ocr · confirmed, medium
- **Lead conversation memo ignores model, so a rerun uses the stale provider** · `src/agents/lead.ts:115` · ai:ocr · confirmed, medium
- **Replay calls admission.pick before reusing an already-completed subagent result** · `src/agents/subagent.ts:64` · ai:ocr · confirmed, medium
- **grep drops all results when rg output exceeds maxBuffer** · `src/agents/tools.ts:230` · ai:ocr · confirmed, medium
- **Retry replaces all verdicts based on counts, losing per-claim coverage** · `src/agents/verify.ts:283` · ai:ocr · confirmed, medium
- **Same-fingerprint claims at different lines share one verdict slot** · `src/agents/verify.ts:326` · ai:ocr · confirmed, medium
- **Negative byte budget makes chunkFile loop forever on very long paths** · `src/index/embed.ts:58` · ai:ocr · confirmed, low
- **embed() keeps every build vector in memory that the caller throws away** · `src/index/embed.ts:189` · ai:ocr · confirmed, medium
- **Index never rebuilt for the same SHA after a model or dims change** · `src/index/embed.ts:248` · ai:ocr · confirmed, medium
- **Snapshot pruning uses readdir order and can delete the previous generation** · `src/index/embed.ts:321` · ai:ocr · confirmed, medium
- **Age-based worktree prune can delete checkouts of paused or sleeping reviews** · `src/git/workspace.ts:145` · ai:ocr · confirmed, low
- **Index build ignores cancellation in queue wait, ls-tree and cat-file** · `src/index/blobs.ts:60` · ai:ocr · confirmed, medium
- **sleep() leaves its abort listener attached after the timer fires** · `src/index/embed.ts:198` · ai:ocr · confirmed, medium
- **chunkFile drops code before the first declaration and truncated long lines** · `src/index/embed.ts:57` · ai:ocr · confirmed, medium
- **GO_IMPORT `^\s*` backtracks quadratically over runs of blank lines** · `src/atlas/structure.ts:16` · ai:ocr · confirmed, low
- **Python `import a, b` records only the first module** · `src/atlas/structure.ts:15` · ai:ocr · confirmed, medium
- **tsconfig path aliases drop the text after `*`, so mid-pattern wildcards resolve wrongly** · `src/atlas/structure.ts:63` · ai:ocr · confirmed, low
- **History loads up to 200 ledgers serially; one failure discards all** · `src/atlas/context.ts:69` · ai:ocr · confirmed, medium
- **Per-rule history stats are computed but never shown** · `src/atlas/history.ts:87` · ai:ocr · confirmed, low
- **Stale 'initializing' worktree lock blocks rebuilding the checkout** · `src/git/workspace.ts:124` · ai:ocr · confirmed, low
- **Ancestry check runs outside build lock, letting the index roll back** · `src/index/embed.ts:247` · ai:ocr · confirmed, medium
- **loadSnapshot doesn't check that matrix size matches chunk count** · `src/index/embed.ts:343` · ai:ocr · confirmed, low
- **Missing or short cat-file records silently yield an incomplete index** · `src/index/blobs.ts:47` · ai:ocr · confirmed, low
- **tsconfig discovery reads every config in the tree without filters or caps** · `src/atlas/structure.ts:47` · ai:ocr · confirmed, low
- **Go package imports expand to every file in the package** · `src/atlas/structure.ts:196` · ai:ocr · confirmed, medium
- **Cache prune can delete another build's in-flight .tmp file** · `src/index/embed.ts:119` · ai:ocr · confirmed, low
- **Symlinked file bypasses exclusions and its target is sent to TypeSafe** · `src/checks/design/jev.py:418` · ai:ocr · confirmed, medium
- **Stacked PR can seed index at a non-default-branch commit, blocking refreshes** · `src/checks/design/task.ts:314` · ai:ocr · confirmed, medium
- **Resumed conversation's first search overwrites saved hits.json** · `src/checks/design/task.ts:143` · ai:ocr · confirmed, low
- **Snapshot load failure not recorded in b.degraded; status reports done** · `src/checks/design/task.ts:104` · ai:ocr · confirmed, low
- **Seven-finding cap applies per area, not to the whole Design section** · `src/checks/design/task.ts:480` · ai:ocr · confirmed, medium
- **Invalid BB_DESIGN_PARALLEL starts no workers; check fails with empty detail** · `src/checks/design/task.ts:355` · ai:ocr · confirmed, low
- **Empty query sentence crashes native Jev search with IndexError** · `src/checks/design/jev.py:468` · ai:ocr · confirmed, low
- **Single-area fallback ignores repo exclude and generated-file filtering** · `src/checks/design/task.ts:340` · ai:ocr · confirmed, medium
- **Misplaced docstring in jgrep_search is a dead string expression** · `src/checks/design/jev.py:500` · ai:ocr · confirmed, low
- **Path-limited prDiff misses renames whose source path is excluded** · `src/git/workspace.ts:187` · ai:ocr · confirmed, medium
- **Self-hit filter compares PR-head ranges against base-revision chunks** · `src/index/embed.ts:393` · ai:ocr · confirmed, medium
- **Unresolved absolute Python imports linearly scan all .py paths** · `src/atlas/structure.ts:136` · ai:ocr · confirmed, medium
- **Concurrent cache misses each rebuild the same import graph** · `src/atlas/context.ts:31` · ai:ocr · confirmed, medium
- **Chunk cap doesn't stop readBlobs from reading the remaining batches** · `src/index/embed.ts:274` · ai:ocr · confirmed, medium
- **Failed snapshot publication leaks uniquely named temp files** · `src/index/embed.ts:310` · ai:ocr · confirmed, medium
- **Symlink loop raises uncaught RuntimeError from inside() on Python 3.11** · `src/checks/design/jev.py:202` · ai:ocr · confirmed, low
- **ck takes top-k over the whole mirror before applying root/exclude filters** · `src/checks/design/jev.py:713` · ai:ocr · confirmed, medium
- **Missing-model error hardcodes jev-latest and ignores TYPESAFE_MODEL** · `src/checks/design/jev.ts:78` · ai:ocr · confirmed, low
- **Literal grep searches the PR checkout, not the default branch** · `src/checks/design/task.ts:134` · ai:ocr · confirmed, medium
- **Python screen hits file collides for IDs that sanitize identically** · `src/checks/design/task.ts:188` · ai:ocr · confirmed, low
- **Unreadable or empty newCode range is screened as empty code** · `src/checks/design/task.ts:249` · ai:ocr · confirmed, medium
- **design_extract truncates serialized JSON into invalid JSON** · `src/checks/design/task.ts:88` · ai:ocr · confirmed, medium
- **The tool accepts arbitrary paths and line numbers from the model, then records them as review findings.** · `src/checks/design/task.ts:225` · ai:ocr · unverified
- **A push, close, or draft conversion can commit during the GitHub calls above, before the asynchronous abort takes effect.** · `src/durable/tasks/review.ts:644` · ai:ocr · unverified
- **Recovery treats an assistant's proposed tool call as a submitted result without checking that it executed successfully.** · `src/durable/tasks/reply-tools.ts:42` · ai:ocr · unverified
- **A repeated waiver's new details are overwritten by the publish merge** · `src/durable/tasks/review.ts:649` · ai:ocr · confirmed, medium
- **Waiver and atlas-correction commits re-run after a restart** · `src/durable/tasks/reply.ts:136` · ai:ocr · confirmed, low
- **Review command promotes pending but not its waiting-queue entry** · `src/durable/router.ts:134` · ai:ocr · confirmed, medium
- **Draft PRs can take a review slot that then aborts immediately** · `src/durable/router.ts:200` · ai:ocr · confirmed, medium
- **Worktree leaks when ensureCheck or the failure check update throws** · `src/durable/tasks/review.ts:354` · ai:ocr · confirmed, medium
- **Reply worktree leaks when a step before the try/finally fails** · `src/durable/tasks/reply.ts:196` · ai:ocr · confirmed, medium
- **Unused `done` checkpoint phase and handler** · `src/durable/tasks/reply.ts:25` · ai:ocr · confirmed, low
- **Unused `asks` array in reduce()'s return value** · `src/durable/router.ts:60` · ai:ocr · confirmed, low
- **Outbox doc comment describes the wrong key format** · `src/durable/docs.ts:156` · ai:ocr · confirmed, low
- **registry.ts comment claims it breaks a cycle that still exists** · `src/durable/tasks/registry.ts:1` · ai:ocr · confirmed, low
- **jgrep retry failure discards partial hits from the first attempt** · `src/checks/design/jev.py:517` · ai:ocr · confirmed, medium
- **Search summary drops query IDs starting with underscore** · `src/checks/design/jev.py:648` · ai:ocr · confirmed, medium
- **TypeSafe classifier calls bypass the admission controller's typesafe cap** · `src/checks/design/jev.ts:81` · ai:ocr · confirmed, medium
- **Pure-rename PRs are triaged as an empty diff and skip design review** · `src/checks/design/jev.ts:118` · ai:ocr · confirmed, medium
- **Changed filenames beginning with '-' break jev.py extract argparse** · `src/checks/design/task.ts:87` · ai:ocr · confirmed, low
- **Search hit coordinates are from the indexed commit, but reviewer reads PR head** · `src/checks/design/task.ts:150` · ai:ocr · confirmed, medium
- **Promise.all fan-outs reject without draining sibling workers (review funnel, aiReview, design areas)** · `src/durable/tasks/review.ts:413` · ai:ocr · confirmed, medium
- **An unchanged head does not make this a replay if the base SHA or ref changed.** · `src/durable/router.ts:114` · ai:ocr · unverified
- **Closing a PR does not stop reply tasks that are already running** · `src/durable/router.ts:123` · ai:ocr · confirmed, low
- **Failures before ensureCheck publish no failing check** · `src/durable/tasks/review.ts:291` · ai:ocr · confirmed, medium
- **Reopened summary-only finding keeps its old commentId and drops from summary** · `src/durable/tasks/review.ts:540` · ai:ocr · confirmed, medium
- **Learning source link uses a review anchor for issue-comment asks** · `src/durable/tasks/reply.ts:300` · ai:ocr · confirmed, low
- **PendingAsk authorCanWrite/isPrAuthor are stored but never read** · `src/durable/docs.ts:37` · ai:ocr · confirmed, low
- **Unused re-exports and imports in reconcile.ts** · `src/durable/tasks/reconcile.ts:51` · ai:ocr · confirmed, low
- **Per-task session-scoped outbox docs are never pruned** · `src/durable/docs.ts:158` · ai:ocr · confirmed, medium
- **Out-of-order PR delivery overwrites newer head SHA** · `src/github/webhooks.ts:112` · ai:ocr · confirmed, low
- **Seeding an unseen PR plus the command queues two full reviews** · `src/github/webhooks.ts:82` · ai:ocr · confirmed, medium
- **A single reconciliation miss is not proof that the previous write failed.** · `src/github/outbox.ts:64` · ai:ocr · unverified
- **Any 422 on PR creation is reported as a successful proposal** · `src/github/learnings.ts:159` · ai:ocr · confirmed, low
- **Command parser treats indented code and HTML comments as live text** · `src/github/events.ts:100` · ai:ocr · confirmed, low
- **unquote corrupts astral-plane characters in quoted git paths (diff.ts and diff-budget.ts)** · `src/github/diff.ts:55` · ai:ocr · confirmed, low
- **Full PR review-comment list is refetched for every long thread** · `src/github/client.ts:271` · ai:ocr · confirmed, low
- **Use strict checks for both `null` and `undefined` to meet the checklist while preserving the current mapping for root comments.** · `src/github/client.ts:183` · ai:ocr · unverified
- **A fingerprint match alone does not prove this is the occurrence a maintainer waived.** · `src/review/gate.ts:55` · ai:ocr · unverified
- **Tool stderr is tailed before redaction and raw child output reaches error details** · `src/review/checks.ts:59` · ai:ocr · unverified
- **A result with a valid `range.start.line` but no `range.end` passes validation and throws while constructing a finding.** · `src/review/checks.ts:67` · ai:ocr · unverified
- **Fully reverted paths leave deltaPaths, so their ledger entries never reconcile** · `src/review/pipeline.ts:109` · ai:ocr · confirmed, medium
- **Nearby OCR finding silently swallows a distinct hunter finding** · `src/review/funnel.ts:170` · ai:ocr · confirmed, medium
- **numstat parsing truncates file paths that contain tabs** · `src/review/areas.ts:64` · ai:ocr · confirmed, low
- **numstat failure produces an empty area plan, so the hunt is skipped** · `src/review/pipeline.ts:125` · ai:ocr · confirmed, low
- **Sanitized suggestion text is still offered as an applicable patch** · `src/review/render.ts:79` · ai:ocr · confirmed, low
- **AI summary hides reviewer-failure detail when status is done** · `src/review/render.ts:153` · ai:ocr · confirmed, medium
- **Omitted-file paths with spaces keep Git's trailing tab** · `src/review/diff-budget.ts:35` · ai:ocr · confirmed, medium
- **OpenGrep findings on deleted files can never be marked fixed** · `src/review/aggregate.ts:158` · ai:ocr · confirmed, medium
- **Retargeting the learnings PR keeps the branch based on the old default** · `src/github/learnings.ts:137` · ai:ocr · confirmed, low
- **Even without a crash, a successful review whose comments are not visible after three polls is recorded as rejected.** · `src/github/outbox.ts:246` · ai:ocr · unverified
- **Webhook body limit is registered twice** · `src/github/webhooks.ts:31` · ai:ocr · confirmed, low
- **Check-fixed reconciliation uses the delta, not the paths the check actually scanned** · `src/review/aggregate.ts:161` · ai:ocr · confirmed, medium
- **Location dedupe lets hidden findings suppress the only visible one** · `src/review/aggregate.ts:67` · ai:ocr · confirmed, medium
- **`_pb2.py` generated-file pattern requires a dot that never appears** · `src/review/areas.ts:32` · ai:ocr · confirmed, medium
- **Area planner has quadratic loops on large connected concerns** · `src/review/areas.ts:138` · ai:ocr · confirmed, low
- **Non-blocking checks ignore repository `exclude` paths** · `src/review/checks.ts:113` · ai:ocr · confirmed, medium
- **Baseline key uses whole source lines, so a same-line edit makes old hits block** · `src/review/checks.ts:274` · ai:ocr · confirmed, medium
- **OCR findings with identical title and anchor line collide on fingerprint** · `src/review/finding.ts:71` · ai:ocr · confirmed, medium
- **Pre-existing focused-check matches enter verifier, consolidator and summary** · `src/review/funnel.ts:104` · ai:ocr · confirmed, medium
- **Per-area hunter cap ignores verification status, drops confirmed findings** · `src/review/funnel.ts:180` · ai:ocr · confirmed, medium
- **`paused` gate option and neutral branch are never used** · `src/review/gate.ts:70` · ai:ocr · confirmed, low
- **Suggestion fences in model prose bypass suggestionApplies** · `src/review/render.ts:78` · ai:ocr · confirmed, medium
- **Required check is per head SHA, so PRs sharing a head share the gate** · `src/github/outbox.ts:112` · ai:ocr · confirmed, medium
- **Sticky summary lookup matches bot replies that quote the marker** · `src/github/outbox.ts:149` · ai:ocr · confirmed, low
- **This GitHub request, and the PR lookup on first use, run before the command is durably recorded and have no deadline.** · `src/github/webhooks.ts:66` · ai:ocr · unverified
- **Review command on unseen closed PR still allocates a review** · `src/github/webhooks.ts:81` · ai:ocr · confirmed, medium
- **Durable PR key is based on a mutable owner/repo name** · `src/github/events.ts:75` · ai:ocr · confirmed, low
- **A pre-existing branch named bumblebee/learnings is trusted blindly** · `src/github/learnings.ts:58` · ai:ocr · confirmed, low
- **reviewThreads fetches comment bodies that no caller reads** · `src/github/client.ts:260` · ai:ocr · confirmed, medium
- **Non-string `severity` or `existing_code` crashes the review's AI phase** · `src/review/ocr-review.ts:223` · ai:ocr · confirmed, low
- **OCR run counts as fully covered even when malformed comments are dropped** · `src/review/ocr-review.ts:198` · ai:ocr · confirmed, low
- **Quota-limited resume failure immediately triggers a fresh OCR run** · `src/review/ocr-review.ts:80` · ai:ocr · confirmed, medium
- **Quota detection matches review comment text in OCR's JSON output** · `src/review/ocr-review.ts:178` · ai:ocr · confirmed, medium
- **The saved-session lookup is scoped to the worktree and refs, not the durable task.** · `src/review/ocr-review.ts:128` · ai:ocr · unverified
- **OCR delegate commands ignore the review task's abort signal** · `src/review/ocr.ts:37` · ai:ocr · confirmed, medium
- **A rule group can return any string path, including paths the preview excluded.** · `src/review/ocr.ts:58` · ai:ocr · unverified
- **OpenGrep coverage is the requested target list, not what was analysed** · `src/scanners/opengrep.ts:158` · ai:ocr · confirmed, medium
- **The durable review checkpoints these results immediately.** · `src/scanners/registry.ts:108` · ai:ocr · unverified
- **Identical opengrep hits are matched to baseline in scan order** · `src/scanners/opengrep.ts:130` · ai:ocr · confirmed, medium
- **`execFile` can return `ENOENT` for a missing review working directory as well as a missing binary.** · `src/scanners/registry.ts:54` · ai:ocr · unverified
- **Relative BB_DATA_DIR breaks OSV snapshot paths in refresh** · `src/scanners/osv.ts:68` · ai:ocr · confirmed, low
- **Fallow treats any JSON stdout as success, ignoring exit code and schema** · `src/scanners/advisory.ts:299` · ai:ocr · confirmed, low
- **This treats permission and I/O failures the same as a deleted file.** · `src/scanners/export.ts:19` · ai:ocr · unverified
- **actionlint adapter ignores base `.github/actionlint.yml` config** · `src/scanners/advisory.ts:214` · ai:ocr · confirmed, medium
- **This guard accepts paths containing a NUL character.** · `src/review/ocr-review.ts:217` · ai:ocr · unverified
- **Prototype keys like `constructor` bypass the severity fallback** · `src/review/ocr-review.ts:241` · ai:ocr · confirmed, low
- **Excluded paths treated as OCR-reviewed when inferring possibly-fixed findings** · `src/review/ocr-review.ts:164` · ai:ocr · confirmed, medium
- **Comma-joined --exclude loses boundaries for patterns containing commas** · `src/review/ocr.ts:36` · ai:ocr · confirmed, low
- **All reviewable filenames passed as argv can exceed ARG_MAX** · `src/review/ocr.ts:45` · ai:ocr · confirmed, low
- **This positional ID becomes the durable subagent memo key and request ID.** · `src/review/ocr.ts:73` · ai:ocr · unverified
- **This accepts an incomplete plan.** · `src/review/ocr.ts:61` · ai:ocr · unverified
- **OCR envelope status and total_tokens are not type-checked** · `src/review/ocr-review.ts:186` · ai:ocr · confirmed, low
- **Symlinked manifests are exported as files containing the link target** · `src/scanners/osv.ts:160` · ai:ocr · confirmed, low
- **Betterleaks identity collides for two same-rule matches on one line** · `src/scanners/betterleaks.ts:106` · ai:ocr · confirmed, medium
- **OpenGrep target filter skips .mts and .cts files** · `src/scanners/opengrep.ts:15` · ai:ocr · confirmed, medium
- **Scratch mkdir failure rejects the whole scan phase** · `src/scanners/registry.ts:70` · ai:ocr · confirmed, low
- **Scanner timeout/abort sends only SIGTERM, with no kill escalation** · `src/scanners/types.ts:54` · ai:ocr · confirmed, low
- **Inherited PATH can resolve bare scanner names from the scanner's cwd** · `src/scanners/types.ts:59` · ai:ocr · confirmed, medium
- **Hadolint runs one process per Dockerfile, one after another** · `src/scanners/advisory.ts:177` · ai:ocr · confirmed, medium
- **Baseline blobs are decoded as UTF-8, which corrupts non-UTF-8 files** · `src/scanners/export.ts:79` · ai:ocr · confirmed, medium
- **ScannerPolicy.security is never read** · `src/scanners/policy.ts:11` · ai:ocr · confirmed, low
- **Identical advisory hits on same-text lines collapse to one fingerprint** · `src/scanners/advisory.ts:107` · ai:ocr · confirmed, medium
- **Ruff with base config still honours the PR's .gitignore at head** · `src/scanners/advisory.ts:141` · ai:ocr · confirmed, medium
- **Git's `remerge` diff only emits patches for two-parent merges.** · `src/scanners/betterleaks.ts:36` · ai:ocr · unverified
- **HEAD symlinks are checked out as regular files and get scanned** · `src/scanners/export.ts:20` · ai:ocr · confirmed, medium
- **Baseline export spawns one sequential git process per blob** · `src/scanners/export.ts:79` · ai:ocr · confirmed, medium
- **Snapshot pruning can delete a snapshot that an in-flight scan uses** · `src/scanners/osv.ts:107` · ai:ocr · confirmed, low
- **Legacy aiReview marks reviewer origin as rerun despite failed batches** · `src/review/pipeline.ts:354` · ai:hunt · confirmed, medium
- **Incremental OCR reviews upstream changes merged into the PR branch** · `src/review/funnel.ts:46` · ai:hunt · unverified
- **untrusted() escaping only handles the exact lowercase closing tag** · `src/agents/prompts.ts:38` · ai:hunt · confirmed, medium
- **Lead token budget is cumulative, so every turn after it is exceeded rebuilds** · `src/agents/lead.ts:226` · ai:hunt · unverified
- **Blocking shell-injection rule matches any .exec with template string** · `rules/opengrep/bumblebee-blocking.yml:45` · ai:hunt · unverified
- **TS port ignores TYPESAFE_BASE_URL; self-hosted servers bypassed by default** · `src/checks/design/jev.ts:63` · ai:hunt · unverified
- **Docs say model: deep is unused, but the code routes it to the main tier** · `docs/checks.md:10` · ai:hunt · confirmed, low
- **Scanners doc misstates the refresh-osv CLI and ast-grep fail-closed behaviour** · `docs/scanners.md:10` · ai:hunt · confirmed, low
- **pickle-loads in blocking pack has MEDIUM confidence, never blocks** · `rules/opengrep/bumblebee-blocking.yml:102` · ai:hunt · confirmed, low
- **Persona report template has broken fences and a stray empty block** · `src/checks/design/persona.md:83` · ai:hunt · unverified

</details>

<details><summary>Refuted by Opus (16)</summary>

- **S607: Starting a process with a partial executable path** · `src/checks/design/jev.py:118` · scanner:ruff · not_a_defect: src/checks/design/jev.py:118         out = subprocess.run(["fish", "-c", "echo $TYPESAFE_API_KEY"], capture_output=True, text=True, timeout=5)
- **S110: `try`-`except`-`pass` detected, consider logging the exception** · `src/checks/design/jev.py:122` · scanner:ruff · not_a_defect: src/checks/design/jev.py:117     try:
        out = subprocess.run(["fish", "-c", "echo $TYPESAFE_API_KEY"], capture_output=True, text=True, timeout=5)
        
- **S310: Audit URL open for permitted schemes. Allowing use of `file:` or custom schemes is often unexpected.** · `src/checks/design/jev.py:140` · scanner:ruff · not_a_defect: src/checks/design/jev.py:140     req = urllib.request.Request(
        API, data=body, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/j
- **S310: Audit URL open for permitted schemes. Allowing use of `file:` or custom schemes is often unexpected.** · `src/checks/design/jev.py:146` · scanner:ruff · not_a_defect: src/checks/design/jev.py:146             with urllib.request.urlopen(req, timeout=30) as r:
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:193` · scanner:ruff · not_a_defect: src/checks/design/jev.py:193     p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:505` · scanner:ruff · not_a_defect: src/checks/design/jev.py:502     cmd = ["jgrep", "--json", "-t", str(threshold), "--concurrency", "4", "--rate", "6", "--retries", "6", "--", sentence, *roots]

- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:556` · scanner:ruff · not_a_defect: src/checks/design/jev.py:556         p = subprocess.run([CK, "--index", "--model", CK_MODEL, "-q", "."], cwd=mirror, capture_output=True, text=True, timeout=Non
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:858` · scanner:ruff · not_a_defect: src/checks/design/jev.py:858     p = subprocess.run([CK, "--version"], capture_output=True, text=True)
- **Two overlapping calls to the exported `dryRun()` can replace each other's service bundle while tasks are still running.** · `src/runtime.ts:30` · ai:ocr · not_a_defect: src/dryrun.ts:148 setServices({
- **A non-serializable `params` value (such as a circular object) throws from the asynchronous `connect` callback, so `callAdmin` never rejec…** · `src/admin/socket.ts:162` · ai:ocr · not_a_defect: src/cli.ts:49 console.log(JSON.stringify(await callAdmin(adminSocket(), "status"), null, 2));
- **Require explicit per-repo authorization before sending source to OpenAI.** · `src/index/embed.ts:170` · ai:ocr · not_a_defect: src/index/embed.ts:2  * Similarity index for the design check's reuse sweep (decided in M0: OpenAI embeddings, no ck).
- **Let a review pin the snapshot revision it selected.** · `src/index/embed.ts:336` · ai:ocr · not_a_defect: src/checks/design/task.ts:117 					// candidate text from the indexed revision the offsets belong to, not the PR checkout
					result[q.id] = await Promise.all(
- **A hunter-only failure falls through to `done` because the absent OCR stage is not `failed`; skipped stages can likewise yield `done` with…** · `src/review/funnel.ts:249` · ai:ocr · handled_at: src/durable/tasks/review.ts:414 					aiOn ? ocrStage(runtime, p, context) : Promise.resolve(null),
- **The limit checks the old file, so an append can push it past `MAX_FILE`, including when it is already exactly at the limit.** · `src/github/learnings.ts:102` · ai:ocr · not_a_defect: src/github/learnings.ts:12 /** The whole file goes into review prompts verbatim; past this, maintainers prune before more is appended. */
const MAX_FILE = 20_00
- **Before merge, GitHub can return a synthetic test-merge SHA in `merge_commit_sha`.** · `src/github/client.ts:370` · ai:ocr · handled_at: src/server.ts:403 mergeSha: p.merged ? (p.mergeSha ?? null) : null,
- **The current caller passes `8`, but this exported helper accepts `0` or a negative value, which never advances the loop toward termination…** · `src/review/ocr.ts:72` · ai:ocr · not_a_defect: src/review/ocr.ts:68 maxFiles = 8,

</details>

### Design
#### Area: src/index + src/log.ts + src/main.ts + 3 more

### [Depth] src/index/embed.ts:L239

**What:** The snapshot module owns serialized writes but leaves the decision about whether to advance the snapshot to its caller.
**Evidence:** `src/checks/design/task.ts:309–329` reads the `current` file directly, checks ancestry, and decides whether to build; `buildSnapshot` and `loadSnapshot` also read that pointer (`src/index/embed.ts:247,340`).
**Why it hurts:** Locality: a change to the pointer format or freshness policy spans the index and the design task. The task should supply the desired revisions, not interpret the index's on-disk state.
**Principle:** Information leakage: same knowledge in two modules (APoSD ch. 5).
**Deeper shape:** Replace the exported build operation with a refresh operation that reads and evaluates the pointer under the existing serialization. The task supplies a preferred revision when it knows the default-branch tip and a fallback for an empty index.

```ts
export function refreshSnapshot(mirror: string, dir: string, opts: {
  preferredSha?: string; fallbackSha: string; cacheDir: string; signal?: AbortSignal;
}): Promise<{ degraded?: string }>;
// Refactoring: Move Function
```
**Cost:** medium, because the refresh module takes over the task's freshness and degradation decisions.

### [Reuse] src/review/diff-budget.ts:L34

**What:** **Converge** the two unified-diff readers on file-section and path parsing, without making prompt fitting build a hunk map.
**Evidence:** `src/review/diff-budget.ts:9–54` splits records and decodes Git paths; `src/github/diff.ts:47–125,164–178` does the same work before producing hunk data for `AnchorMap.fromDiff` at line 197.
**Why it hurts:** Locality: changes to Git quoting, rename headers, or hunkless records need to be made in two modules. Both callers want the same file record; the budgeter can slice the original text while the anchor reader alone interprets the hunks.
**Principle:** Structural duplication counts even when text differs (Fowler, *Refactoring*, “Duplicated Code”).
**Deeper shape:** Delete the budgeter's split/path/quote helpers and have both readers consume the same lightweight section records.

```ts
export function unifiedDiffSections(diff: string): Iterable<{
  oldPath: string | null; newPath: string | null;
  status: FileDiff["status"]; binary: boolean;
  start: number; hunkStart: number; end: number;
}>;
// Refactoring: Extract Function
```
**Cost:** medium, because the anchor reader must consume section ranges instead of walking file headers itself.

### [Seam placement] src/review/aggregate.ts:L155

**What:** The publication module infers what silence means from origin names and review-wide paths instead of receiving evidence from the modules that ran the reviews.
**Evidence:** `src/durable/tasks/review.ts:499–507` passes separate completion, coverage, delta, and rerun collections; `src/review/checks.ts:114–116` chooses the actual scope per check; legacy review prompt construction lives in `src/review/pipeline.ts` and `src/agents/prompts.ts:42–59`, while `aggregate` keeps a separate list of legacy origins at line 51.
**Why it hurts:** Locality: a change to what a reviewer sees, which files a check examines, or what a completed run can establish must also be reflected in publication. Keep the ledger comparison in `aggregate`, but let each stage describe which absent findings it can speak to.
**Principle:** Information leakage: same knowledge in two modules (APoSD ch. 5).
**Deeper shape:** Replace the four collections with one per-origin description of what an absence establishes and where. This is presentation evidence, not input to the gate.

```ts
type AbsenceEvidence = ReadonlyMap<string, {
  paths: ReadonlySet<string> | "whole-pr";
  conclusion: "fixed" | "possibly-fixed";
}>;
// Refactoring: Introduce Parameter Object
```
**Cost:** medium, because scanner, focused-check, and AI results must supply their own evidence.

### [Reuse] src/review/checks.ts:L153

**What:** **Converge** the baseline matching loops that consume one base occurrence per matching head occurrence.
**Evidence:** `src/scanners/opengrep.ts:120–131` and `src/scanners/advisory.ts:86–96` both count base keys and decrement a count for each matching head result, just as the focused check does.
**Why it hurts:** Locality: the rule for repeated baseline hits lives in three modules. The key is the only variation in the matching step; each caller can still choose its own source text, key, and occurrence anchor.
**Principle:** Structural duplication counts even when text differs (Fowler, *Refactoring*, “Duplicated Code”).
**Deeper shape:** Replace the three count-and-decrement loops with a matcher over precomputed keys. Leave scanner I/O and finding construction with their current owners.

```ts
export function baselineMatcher(baseKeys: Iterable<string>): {
  consume(headKey: string): boolean;
};
// Refactoring: Extract Function
```
**Cost:** small, because the callers already compute the keys and only the counting logic moves.

### [Seam placement] src/review/areas.ts:L96

**What:** The area planner requires its caller to estimate the review size before the planner applies the filtering and weighting rules that define that size.
**Evidence:** `src/review/pipeline.ts:124–145` estimates `logic`, reads `BB_AREA_LINES`, and decides whether to load the import graph; `planAreas` reads the same threshold, filters skipped paths, and adjusts zero-weight files at lines 101–110.
**Why it hurts:** Locality: changing what counts toward the area budget requires revisiting both the graph-loading decision and the packing decision. The caller should provide a way to load the graph, not a second size calculation.
**Principle:** Pull complexity downward (APoSD ch. 8).
**Deeper shape:** Let the planner request edges for its eligible paths only after applying its budget policy. Remove the caller's estimate and eager edge preparation; keep graph acquisition in the supplied function.

```ts
export function planAreas(weights: readonly FileWeight[], opts: {
  exclude?: (path: string) => boolean; maxLines?: number; maxAreas?: number;
  loadEdges: (paths: readonly string[]) => Promise<ReadonlyMap<string, readonly string[]>>;
}): Promise<AreaPlan>;
// Refactoring: Move Function
```
**Cost:** medium, because the planner becomes asynchronous and the caller's prepass moves into it.

### [Reuse] src/review/finding.ts:L73

**What:** **Converge** finding wording changes on one operation that preserves the fingerprint without requiring callers to maintain `meta.fpTitle`.
**Evidence:** `src/review/funnel.ts:145–164` and `src/agents/consolidate.ts:304–313` each copy the same original-title fallback before rewriting wording; `fingerprint` interprets that private convention.
**Why it hurts:** Locality: finding identity depends on every wording pass knowing which metadata to preserve, including when a previous pass already rewrote the title. Both callers can drop that bookkeeping and keep their own verdict, severity, and placement logic.
**Principle:** Information leakage: same knowledge in two modules (APoSD ch. 5).
**Deeper shape:** Put the wording update beside `fingerprint` and remove explicit `fpTitle` handling from both callers.

```ts
export function rewriteFinding(finding: Finding, wording: {
  title?: string; body?: string;
}): Finding;
// Refactoring: Extract Function
```
**Cost:** small, because only the two wording paths and the finding module change.

Intentional duplication, checked against `src/review/funnel.ts`: legacy reviewer agreement and funnel overlap matching use different evidence and decide different outcomes.

Reuse sweep: semantic search returned no candidates; literal search and source reads supplied the neighbors above.

Out of scope: correctness, security, style, and test coverage.

#### Area: src

### [Reuse] src/checks/design/task.ts:L365

**What:** The design check implements a second durable reviewer lifecycle instead of varying the tool setup and submission format in the existing runner.
**Evidence:** `src/agents/subagent.ts:83–127,185–187` already owns task-scoped conversation creation, memoized identity, worktree binding, admitted execution and cleanup. `src/review/checks.ts:221` uses that runner for focused checks. Design repeats the lifecycle at `src/checks/design/task.ts:365–446` while adding its own submission and search state.
**Why it hurts:** Locality: changing how an admitted model is paired with a resumed conversation, how prompts are captured, or when a reviewer is unbound requires knowing about both runners.
**Principle:** Copy-with-tweak: the delta is a parameter or a slot (Refactoring, “Parameterize Function”).
**Deeper shape:** **Generalize existing.** Let `runSubagent` own the lifecycle for both call sites. Keep design’s tools, scratch state, and structured report in an adapter; keep the ordinary finding submission as the default. Both callers then supply a prompt and a submission format, not a conversation protocol.

```ts
interface ReviewerSubmission<T> {
  readonly extension: Extension;
  readonly codeMode?: ReviewerCodeMode;
  bind(id: ConversationId, requestId: string, context: Context): Promise<{
    collect(): Promise<T | undefined>;
    dispose(): Promise<void>;
  }>;
}
// Refactoring: Parameterize Function
```
**Cost:** medium, because the shared runner must preserve durable request identity and the design-specific submission recovery.

### [Seam placement] src/config/repo-config.ts:L59

**What:** The repository config loader must anticipate every scanner’s filenames before any scanner can read its own settings.
**Evidence:** `src/scanners/betterleaks.ts:47,56` owns the config and ignore precedence, while `src/scanners/advisory.ts:132,176,214` and `src/scanners/osv.ts:225–229` select their own inputs. `src/review/pipeline.ts:177` just forwards the preloaded map from `loadBaseConfig` to those adapters.
**Why it hurts:** Locality: adding a supported filename changes both the scanner that interprets it and the unrelated repo-config inventory. The pipeline also has to carry a map it never interprets.
**Principle:** Pull complexity downward (APoSD ch. 8).
**Deeper shape:** Replace `scannerFiles` and `baseFiles` with a reader that the pipeline binds once to the same trusted revision. Each scanner asks only for its own files and keeps fallback order in one place; the reader does not expose the head worktree or the dry-run overlay.

```ts
interface ScanContext {
  readBaseFile(path: string): Promise<string | undefined>;
}
// Refactoring: Move Function
```
**Cost:** medium, because the context and each config-reading scanner change together.

### [Seam placement] src/checks/design/task.ts:L313

**What:** The design check reads the index’s on-disk `current` pointer and decides whether to publish before handing off to the snapshot module.
**Evidence:** `src/index/embed.ts:235–255` already serializes builds and reads `current` within that serialization; the same module publishes the pointer at `src/index/embed.ts:307–315` and interprets it again at `src/index/embed.ts:336–340`.
**Why it hurts:** Locality: the snapshot layout and the rules for advancing the pointer are split across the check and the writer. A publication-policy change has to account for decisions made outside the writer’s serialization.
**Principle:** Information leakage: same knowledge in two modules (APoSD ch. 5).
**Deeper shape:** The design check supplies a candidate SHA and whether it is only a fallback for a missing index. Move pointer inspection and the advance decision into the existing serialized refresh implementation, returning a degradation reason for the report.

```ts
declare function refreshSnapshot(
  mirror: string, dir: string,
  candidate: { sha: string; onlyIfMissing?: boolean },
  opts: SnapshotBuildOptions,
): Promise<{ degraded?: string }>;
// Refactoring: Move Function
```
**Cost:** medium, because revision policy moves into the publisher while the caller retains stacked-PR selection and reporting.

### [Reuse] src/durable/router.ts:L390

**What:** Periodic repair repeats the slot-release transition instead of sharing it with normal review completion.
**Evidence:** `src/durable/router.ts:246–253` removes the held entry, clears the matching active review and requeues eligible pending work. `repair` repeats those three mutations at `src/durable/router.ts:391–394`; review completion and abort both call `releaseSlot` (`src/durable/tasks/review.ts:681,693`).
**Why it hurts:** Locality: a change to what releasing a slot means must be mirrored in repair, where the same transition is embedded in a larger transaction.
**Principle:** Structural duplication counts even when text differs (Refactoring, “Duplicated Code”).
**Deeper shape:** **Converge.** Both paths call one transaction-side detach operation. Repair keeps its ownership recheck and kicks once after the batch; normal completion kicks immediately. Keep repair candidates as `{ pr, taskId }` internally rather than encoding and reparsing them before the call.

```ts
declare function detachReviewSlot(
  tx: Tx, slots: Slots, held: { pr: PrKey; taskId: number }, now: number,
): Promise<void>;
// Refactoring: Extract Function
```
**Cost:** small, because both implementations already live in the same module and the two kick schedules stay unchanged.

### [Cohesion] src/dryrun.ts:L26

**What:** The in-process dry run imports the network server to get shared workflow assembly.
**Evidence:** `src/dryrun.ts:154–161` uses scanner defaults and the Harness factory without opening listeners. `src/server.ts:43–85,114–125` defines and uses the same assembly, then separately starts admin, login and HTTP listeners at `src/server.ts:180–226`. `ROOT` already lives in `src/runtime.ts:39`.
**Why it hurts:** Locality: adding a durable tool or task registration changes the network entry module, and the dry run loads that module even though it only needs the workflow. Conversely, dry-run assembly must know where the server keeps scanner defaults.
**Principle:** Single responsibility: one reason to change (CC, SRP).
**Deeper shape:** Move, rather than wrap, `openHarness` and its registration list into durable assembly. Move scanner defaults to the scanner module and import `ROOT` from its owner. Both entry points retain their own storage, listener and lifecycle choices.

```ts
// durable/harness.ts
export declare function openHarness(storage: Storage, models: MutableModels): Promise<Harness>;
// scanners/registry.ts
export declare function scannerSettings(config: Config, toolsDir?: string): ScannerSettings;
// Refactoring: Move Function
```
**Cost:** small, because the shared functions already exist and the change redirects their imports without introducing an adapter.

### [Reuse] src/checks/design/task.ts:L353

**What:** Area fan-out implements a local worker queue for the same bounded scheduling job as the reviewer pool.
**Evidence:** `src/agents/subagent.ts:192–214` already assigns each input an index, bounds parallelism, and waits for in-flight work before propagating a thrown error. `src/agents/hunt.ts:194` uses it for area reviews. Design’s `designArea` returns ordinary area failures as values, so its partial-result policy can stay in the callback.
**Why it hurts:** Leverage: design does not get the existing pool’s teardown guarantee, and maintainers have two worker loops to revisit when review task shutdown changes.
**Principle:** Search before you write (Local heuristics).
**Deeper shape:** **Reuse as-is.** Delete the queue and worker loop; keep area result collection in the callback and use the existing pool for scheduling.

```ts
declare function pool<T>(
  items: readonly T[], n: number, fn: (item: T, index: number) => Promise<void>,
): Promise<void>;
// Refactoring: Inline Function
```
**Cost:** small, because the existing worker already receives an area and its index.

### [Reuse] src/cli.ts:L17

**What:** The CLI and server independently define the data directory and socket layout.
**Evidence:** `src/config/env.ts:12,68` supplies `/data` and builds the admin socket path, `src/server.ts:202` derives the login path by rewriting the admin filename, and `src/cli.ts:17–19` builds both endpoints again.
**Why it hurts:** Locality: moving or renaming a socket requires edits on both sides of the connection. Loading all of server config in the CLI would trade that duplication for an interface that includes unrelated settings and secret-file reads.
**Principle:** Structural duplication counts even when text differs (Refactoring, “Duplicated Code”).
**Deeper shape:** **Converge.** Share the data-directory default and a pure socket-path function. Server config and the CLI both use it, while only server config reads secrets; delete the CLI path helpers and the filename rewrite.

```ts
export declare const DEFAULT_DATA_DIR: string;
export declare function socketPaths(dataDir?: string): {
  adminSocket: string;
  loginSocket: string;
};
// Refactoring: Extract Function
```
**Cost:** small, because both callers already know the data directory.

Default-branch search returned no ranked candidates; cross-area neighbors were confirmed with repository search and direct reads.

#### Area: src

### [cohesion] src/review/funnel.ts:L271

**What:** The funnel summary reconstructs finding placement from raw metadata instead of consuming the placement decision already made for publishing.
**Evidence:** `src/review/aggregate.ts:123–148` interprets placement, verification, severity, and ledger status for inline eligibility; `src/durable/tasks/review.ts:592–596` then repeats the waiver and suppression filter and passes the minimum severity into `funnelSummary`. The two lists are not identical, but they are two outputs of the same routing policy.
**Why it hurts:** Locality: changing how an explicit placement overrides a verifier verdict requires coordinating the inline path, the funnel lists, and the task that feeds them.
**Principle:** Together vs apart: bring together when modules share information (APoSD ch. 9).
**Deeper shape:** Have `aggregate` return the routed funnel lists alongside its existing outputs. Keep row formatting in `funnelSummary`, and remove the task-level eligibility pass. Keep funnel lists distinct from the fallback list for unanchored comments.

```ts
type FunnelLists = { review: readonly Finding[]; refuted: readonly Finding[];
  huntOverlap: number; merged: number };
// Add funnelLists: FunnelLists to the existing Aggregated result.
function funnelSummary(lists: FunnelLists, work: FunnelWork): FunnelSummary;
// Refactoring: Move Function
```

**Cost:** Medium refactor, because list routing moves into aggregation while inline freshness and anchor handling stay separate.

### [reuse] src/scanners/advisory.ts:L86

**What:** The advisory scanner implements the same one-for-one baseline matching as two sibling diagnostic flows.
**Evidence:** `src/scanners/opengrep.ts:120–131` and `src/review/checks.ts:137–159` also count base keys and consume at most one match per head diagnostic. Advisory keys on normalized line text; the other callers supply their own match keys and retain their own finding construction.
**Why it hurts:** Locality: the rule that one baseline occurrence can account for only one head occurrence has three implementations, even though the tool-specific work ends once each key is built.
**Principle:** Structural duplication counts even when text differs (Fowler, *Refactoring*, “Duplicated Code”).
**Deeper shape:** **Converge** on a key matcher. Each caller supplies keys and consumes matches in head order; none needs its own counting or decrement loop.

```ts
function baselineMatcher(keys: Iterable<string>): { consume(key: string): boolean };
// Refactoring: Extract Function
```

**Cost:** Small refactor, because key selection, scan execution, and finding construction stay in their current modules.

### [reuse] src/review/pipeline.t

### Findings
30 new inline comment(s) this run · 572 open · 542 below threshold

<sub>Cost: 29,249,570 tokens · ~$27.409 list-price · ocr/gpt-6.2-sol, claude-code/claude-opus-5-5</sub>
<sub>Reviewed: `5a32af3` · run 1.12</sub>
<!-- bb:run=1.12 -->