# Bumblebee dry run: local/bumblebee#1

## Inline comments (30)

### `Dockerfile:93`

🔴 **Global CLI installs pin only top-level versions, not transitive dependencies**

`npm install -g` of OCR, claude-code and fallow uses no lockfile, so transitive dependency ranges resolve fresh on every rebuild. This undercuts the image's "everything pinned" supply-chain stance. Install these CLIs from a dedicated package.json and lockfile with a frozen install, then add their bin dir to PATH.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `60d8c6bf8c56857b` · reply to discuss or mark false positive</sub>

---

### `src/durable/tasks/review.ts:745`

🔴 **Design check ignores the repo's `ai: false` and sends code to triage, embeddings and design models**

`runDesign` checks only `checks.design` and `input.aiEnabled`. It never looks at `p.base.config.ai`, which the other AI stages respect. A repo with AI turned off still has its diff sent to the triage and design models, and its default-branch source chunks sent to OpenAI embeddings when OPENAI_API_KEY is set. Add `|| !p.base.config.ai` to the guard.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `39945b749e8dafeb` · reply to discuss or mark false positive</sub>

---

### `src/scanners/types.ts:54`

🔴 **bbtool user is never used: scanners and agent tool I/O run as the uid that can read /data/auth**

The Dockerfile creates `bbtool` (UID 10002) and says it runs scanners and agent tool I/O without read access to /data/auth. Nothing in src refers to it. `exec`/execFile passes no uid/gid and there is no privilege-dropping wrapper, so tools that process attacker-controlled PR content run as `bumblebee`, which owns the GitHub App key and Claude credentials. Scrubbing the environment does not stop filesystem reads. Either run tool I/O as UID 10002 (uid/gid options, setpriv, or a worker) with matching scratch and worktree permissions, or remove the claim.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `7cfe71b8ee6c2a77` · reply to discuss or mark false positive</sub>

---

### `src/server.ts:172`

🔴 **Public /webhooks buffers an unbounded body before checking the signature**

The handler calls `c.req.text()` before HMAC verification, and neither Caddy nor the app sets a body limit. Unauthenticated clients can exhaust memory. Add Hono `bodyLimit` (GitHub caps payloads at 25 MB) so the cloudflared path is covered too, plus `request_body { max_size 25MB }` in the Caddyfile. A `read_body` timeout in Caddy would also stop slow, incomplete uploads from holding connections open.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `f8d55098d05adc5e` · reply to discuss or mark false positive</sub>

---

### `Dockerfile:82`

🟠 **vendor/pi-claude-code is not tracked, so build:vendor and the Docker build fail**

`build:vendor` (which docs/setup.md tells users to run) and the Dockerfile's `COPY vendor` + `tsc -p vendor/pi-claude-code/tsconfig.json` both need vendored source that isn't in the repo. Only `dist` is gitignored. Commit the pinned adapter source, or fetch it from a pinned revision.

Also in this hunk (1):
- L110: /data volume is root-owned, so the non-root server can't create its directories

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `aa9e11f5bc64b11c` `d22d3b5f3e643a97` · reply to discuss or mark false positive</sub>

---

### `package.json:46`

🟠 **pnpm-lock.yaml is not committed, so the Docker build fails**

The Dockerfile runs `COPY package.json pnpm-lock.yaml ...` and then `pnpm install --frozen-lockfile`, but the repo has no lockfile. A clean `docker build` fails at the COPY. Commit the generated lockfile.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `db364e28e0adade8` · reply to discuss or mark false positive</sub>

---

### `src/agents/prompts.ts:52`

🟠 **PR filenames, atlas text and ledger slice sit outside untrusted() blocks in reviewer prompts**

`reviewerInput` puts file paths from the PR, the atlas text and the ledger slice straight into instruction-style text, outside any `untrusted()` wrapper. A PR author controls filenames, so a crafted path could carry injected instructions that the model reads as task text. Put these fields in labeled `untrusted()` blocks.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `0f7a1c129817c3da` · reply to discuss or mark false positive</sub>

---

### `src/agents/subagent.ts:98`

🟠 **Tool results kept only in memory are lost when a durable phase reruns**

The conversation IDs and requestIds are durable, but report_findings, submit_checks, submit_design and submit_reply write their results into in-process maps that are rebuilt empty on every call. After a restart, or after one parallel stage throws RetryLater, the durable submit returns the finished turn without re-running the tool. Reviewers then report `done` with no findings, verifier chunks fail, the design report is lost ("ended without submit_design"), and replies fall back to the apology text. Persist each tool payload (runtime.memo or a doc keyed by conversation/spec) and restore it on rerun.

Also in this hunk (1):
- L117: Clean exit without report_findings is counted as completed review

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `9971c33398d434aa` `b1c31f6fdcace52a` · reply to discuss or mark false positive</sub>

---

### `src/atlas/structure.ts:26`

🟠 **tsconfig comment stripper eats `/*` inside strings; null config throws**

The block-comment regex doesn't skip string literals. In a typical tsconfig, the `/*` in `"@/*"` starts a fake comment that runs to the next `*/`, for example in `"include": ["src/**/*"]`. The JSON then fails to parse or parses wrong, and the aliases are silently dropped. Separately, a tsconfig that parses to `null` makes `cfg.compilerOptions` throw outside the try. A non-array `paths` value does the same at `v.map`. Either one rejects `buildImportGraph`, so the whole graph is lost. Use a JSONC parser and validate the shape before use.

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `0450398b3be54a2e` · reply to discuss or mark false positive</sub>

---

### `src/checks/design/task.ts:80`

🟠 **Design tools read model-supplied paths outside the worktree**

`design_extract` passes model-chosen paths to `cmd_extract`, which reads `repo / p` with no containment check. In Python an absolute `p` replaces `repo` entirely, and `..` or checked-in symlinks also get followed. `design_screen`'s `--new-code FILE:START-END` goes through `read_range`, which does the same `(repo / path).read_text()`. Prompt injection in the PR can steer the reviewer into reading service-readable files such as secrets or config. Extract echoes their contents back, and screen sends them to Jev. Fix: resolve each path, including rglob entries and symlinks, and reject any that leaves `repo`. Better still, read the blobs from git at the reviewed SHA.

<sub>AI review (Sol + Opus agree) · `ocr.security` · fp `5020b3191b764b76` · reply to discuss or mark false positive</sub>

---

### `src/checks/design/task.ts:127`

🟠 **Each design_search overwrites earlier candidates in hits.json**

Each `design_search` call writes the whole result map over `scratch/hits.json`. A second search, or a parallel one, which the codemode hint explicitly encourages, deletes the candidates from the first call. `design_screen` then finds nothing for those ids, writes `[]`, and reports no candidates instead of an error. Fix: merge results into the stored map keyed by query id, or key them by search call, and make screen report an error for unknown ids.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `55cd5e365f8bbea1` · reply to discuss or mark false positive</sub>

---

### `src/cli.ts:64`

🟠 **--show-prompt shows nothing under the default funnel pipeline**

The only `prompts` sink call is in the legacy branch of the review task. The `funnel` pipeline is the repo-config default, and it returns early without ever emitting prompts. So `--show-prompt` silently prints nothing for most repos. Capture prompts in the funnel stages, or warn that the option only works with the legacy pipeline.

Also in this hunk (1):
- L83: JSON output overwrites the Markdown when --out doesn't end in .md

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `aaa2928cdcd6e2d9` `bd437286d2edf236` · reply to discuss or mark false positive</sub>

---

### `src/config/env.ts:53`

🟠 **TYPESAFE_API_KEY_FILE never reaches the Jev classifier or jev.py**

`loadConfig` resolves `TYPESAFE_API_KEY` from the `_FILE` variant, but nothing uses that value. `Jev` defaults to `process.env.TYPESAFE_API_KEY` and is constructed without a key. The Python launcher also passes `process.env.TYPESAFE_API_KEY`. With only the file secret configured, design triage and screening run as if no key existed. Pass `services().config.TYPESAFE_API_KEY` to both.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `f247b866835dafee` · reply to discuss or mark false positive</sub>

---

### `src/dryrun.ts:44`

🟠 **Relative `--local` path breaks fetch from inside the bare mirror**

`rev-parse` runs `git -C l.dir`, so it resolves the path from the caller's cwd. The same relative string then becomes `remote.origin.url`, and the fetch runs with `cwd` set to the mirror directory, where `./repo` doesn't exist, so the fetch fails. Resolve the path once with `path.resolve(l.dir)` and use that for both `rev-parse` and `cloneUrl`.

```suggestion
const dir = resolve(l.dir); // use dir for rev-parse and cloneUrl
```

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `3d0884c75a204437` · reply to discuss or mark false positive</sub>

---

### `src/durable/tasks/reply.ts:255`

🟠 **AI finding suppressed even when the model says the dispute is wrong**

The prompt defines `false_positive` as the developer *arguing* the finding is wrong, and asks the model to say in its free-text answer whether it agrees. The code suppresses the ledger entry and resolves the thread on that classification alone. So the PR author can dismiss a valid AI finding just by disputing it, even when the bot's answer says the finding stands. Add a separate structured verdict (e.g. `agreesFalsePositive: boolean`) to submit_reply and suppress only when it is true.

Also in this hunk (1):
- L309: Waiver requeue overwrites a pending review and disables its AI pass

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `8e50c4fa9e9151c6` `2ec7dd369fc69a7d` · reply to discuss or mark false positive</sub>

---

### `src/durable/tasks/review.ts:146`

🟠 **Same-generation reruns reuse previous run's outbox intents and Check Run**

The outbox key and Check Run external_id are both `${pr}:${generation}`. A `@bumblebee review` command, or a check rerequest while nothing is pending, enqueues a new task with the current generation. In the new task, `check.create` and `check.complete` are already `done`. It gets the old check ID back, never updates the check, and also reuses the summary intent. Key the outbox and external_id by something stable per task, such as `${generation}.${taskId}`, so a retry inside one task reuses it but a new task does not.

Also in this hunk (1):
- L582: Publish overwrites the ledger with a stale snapshot and drops waivers

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `1fa9bde6195088b1` `30553e1dd0f3497a` · reply to discuss or mark false positive</sub>

---

### `src/git/workspace.ts:33`

🟠 **Installation token leaks through git error messages into logs and the public Check Run**

`git()` puts the auth header on argv (`-c http.extraHeader=Authorization: Basic <base64 token>`). When a git command fails, Node's execFile error message contains the full command line. `guarded` in review.ts logs that message and writes `message.slice(0,500)` into the public Check Run summary. The reply task logs it too. Pino redacts by key, not by content, so the string passes through unchanged. The token is also visible in `ps`. Pass the header through GIT_CONFIG_COUNT/KEY/VALUE env vars, scrub command errors, and publish a fixed message with the phase name and a correlation ID instead.

<sub>AI review (Opus) · `secrets` · fp `ecee1f9096754ecc` · reply to discuss or mark false positive</sub>

---

### `src/github/webhooks.ts:100`

🟠 **kick_index/kick_atlas effects are dropped, so the similarity index is never refreshed**

server.ts never wires `onEffect` into mountWebhooks, so kick_index and kick_atlas are thrown away. The design task builds the index only when `current` is missing, which leaves the snapshot frozen at its first build, and atlas never updates on merge. Searches read line ranges from the PR worktree, so stale hits can point at the wrong code. On stacked PRs, `baseRefName` may also pick the parent branch instead of the default branch. Handle the effects, or rebuild when the snapshot SHA differs from the default-branch SHA.

<sub>AI review (Opus) · `contract` · fp `424ca1a18a8cba9d` · reply to discuss or mark false positive</sub>

---

### `src/index/embed.ts:212`

🟠 **design_search applies every query's self-range exclusions to all queries**

`design_search` combines every query's file/start/end into one `excl` list. `search` then filters every query's results against the whole list. When a batch covers two changed symbols, each symbol's range is hidden from the other query, even when that range is the best reuse candidate. Pass each query's self range with its query, as a per-query exclude, and filter only that query's results.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `4ebe710007fd04de` · reply to discuss or mark false positive</sub>

---

### `src/review/checks.ts:87`

🟠 **Blocking ast-grep check failure doesn't fail the gate**

If a deterministic check has `blocking: true` and ast-grep fails (the binary is missing, the rule is invalid, it times out, or a delta path was deleted), the check only gets added to `out.failed` and produces no findings. computeGate looks only at `checkFindings` and security scanner completions, so the gate passes. That breaks the promise that the gate fails closed. Fix: pass the failed blocking checks to computeGate and count them as incomplete.

<sub>AI review (Opus) · `fail-open` · fp `5d1109779d56ed78` · reply to discuss or mark false positive</sub>

---

### `src/review/checks.ts:104`

🟠 **Blocking checks block on pre-existing matches in touched files**

ast-grep scans whole files, so every hit in a changed file becomes a blocking finding, including code that already existed at the merge base. Scanners subtract base findings (`meta.preexisting`), but checks don't, so editing one line in a file with old violations fails the gate. That contradicts the rule that findings only block when they are new versus the merge base. Fix: also run the rule at the merge base, or keep only hits that overlap the changed hunks.

<sub>AI review (Opus) · `logic` · fp `105579b0d979433b` · reply to discuss or mark false positive</sub>

---

### `src/scanners/betterleaks.ts:101`

🟠 **Betterleaks fingerprint merges distinct leaks at same rule/file/line**

The anchor is built from RuleID, File and the last segment of the gitleaks Fingerprint, which is the line number. The commit is left out. If one commit adds secret X and a later commit replaces it with secret Y on the same line, both findings get the same fingerprint, so one waiver silently covers both. Add a non-secret per-occurrence component, such as a hash of the redacted match plus the commit, or scope waivers to commits.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `bac85b189a5652ee` · reply to discuss or mark false positive</sub>

---

### `src/scanners/opengrep.ts:50`

🟠 **OpenGrep `errors` (e.g. per-file timeouts) ignored; scan still reports ok**

Only `results` is read from the JSON report. With `--timeout 30`, a target that times out or fails to parse shows up in `errors` while the exit code stays 0 or 1, so the scanner returns `completion: "ok"` and the gate counts that file as covered. Fix: parse `errors` and return `tool_failed` when any error refers to a target (timeout or parse failure).

Also in this hunk (2):
- L68: Head scan honors the PR's own .semgrepignore, not the base copy
- L41: Changed-file paths starting with `-` are parsed as tool options (opengrep, ruff, hadolint, OCR)

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `1c7de33bd2a135bd` `8fea22d576fbccf6` `133c879d0d3379be` · reply to discuss or mark false positive</sub>

---

### `src/server.ts:123`

🟠 **OSV DB is never refreshed automatically, so dependency scans fail closed after 48h**

Only the manual `refresh-osv` admin handler calls `refreshOsvDb`. The reconciler never does, even though docs/scanners.md says it refreshes twice a day. Once the stamp is older than 48h, every PR that touches a dependency gets `infra_unavailable` and its gate is blocked. Refresh from the reconciler (or a separate durable task) when the stamp is near expiry, and log failures.

Also in this hunk (3):
- L154: Documented `bumblebee refresh-osv` CLI command doesn't exist
- L158: rules/osv-probe is missing, so OSV refresh always fails
- L233: Reconcile never emits `reopened`, so missed reopens stay closed

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `5c6d5e2b63bb2c2a` `c3562d306f683797` `7136c8fe1f7d55a8` `ee6df1c07b425833` · reply to discuss or mark false positive</sub>

---

### `src/config/repo-config.ts:105`

🟡 **Invalid YAML in base config throws and fails the whole prepare phase**

`parseYaml` throws on a syntax error before `safeParse` runs, and so does `splitFrontmatter` for a check file. The exception escapes `loadBaseConfig` and `prepare`, and the guarded handler fails the review before any Check Run exists (`checkRunId` is assigned only after `prepare`). One broken YAML file on the base branch stops every review of that repo, and the config problem never appears in the summary. Wrap each parse in try/catch and push the message into `errors`.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `952eaf149848ee44` · reply to discuss or mark false positive</sub>

---

### `src/durable/router.ts:89`

🟡 **Reopening a draft PR leaves it closed, so it is never reviewed**

`normalize` maps `reopened` on a draft PR to action `draft`. The draft branch never resets `closed`, `merged` or `epoch`, and the later `ready` event does not reset them either. Only the `reopened` action does. The PR stays `closed: true`: `kick` drops its pending review and comments are ignored. Fix: emit a reopen event that carries the draft flag, or reset the closed state in reduce whenever a pr event arrives while `closed` is set, before handling the draft case.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `74198859f39db717` · reply to discuss or mark false positive</sub>

---

### `src/models/admission.ts:123`

🟡 **Aborted waiters stay queued and swallow slot wake-ups**

When a waiter is aborted, its promise rejects, but its `resolve` stays in `s.waiters`. On the next release, `shift()` calls that dead resolve, and a live waiter is never woken even though a slot is free. If nothing else releases, that waiter hangs forever. The abort listener is also never removed once the wait resolves, and a signal that is already aborted never rejects. Fix: remove the resolver from `waiters` on abort, check `signal.aborted` up front, and remove the listener once resolved.

<sub>AI review (Opus) · `concurrency` · fp `955451e107ea7753` · reply to discuss or mark false positive</sub>

---

### `src/scanners/advisory.ts:173`

🟡 **Hadolint and actionlint head runs pick up config added by the PR**

When base has no config, hadolint (`.hadolint.yaml`) and actionlint (`.github/actionlint.yaml`) run in the worktree without an explicit config, so they discover whatever config the PR adds. The base runs in scratch have none. A PR can change its own rules, which breaks the config-from-base rule. Pass an explicit base or empty config to both runs.

<sub>AI review (Sol, verified by Opus) · `ocr.bug` · fp `b8ffddeaa86d8d9e` · reply to discuss or mark false positive</sub>

---

### `src/scanners/osv.ts:139`

🟡 **Missing OSV DB stamp scans online instead of failing closed**

When `.bb-refreshed` is missing, `dbAgeMs` returns undefined, `offline` becomes false, and both trees are scanned online against the live osv.dev API. The file header and docs/scanners.md both say a missing DB must report `infra_unavailable`. Online, the base and head scans also have no shared snapshot, and the PR's dependency list goes to an outside service. If `age === undefined`, return `infra_unavailable`.

<sub>AI review (Sol, verified by Opus) · `ocr.security` · fp `fa2631b923c92bf8` · reply to discuss or mark false positive</sub>

---

### `src/scanners/registry.ts:88`

🟡 **Global per-scanner breaker trips on repo-specific failures, blocking other repos**

The breaker map is process-wide and keyed only by scanner name. Every non-ok completion counts against it, including `tool_failed` caused by one repo's input, such as a malformed base `.betterleaks.toml` that makes the tool exit non-zero. Three such reviews open the circuit for 10 minutes, and every other repository then gets `infra_unavailable`, which fails closed and blocks their gates. Only count real infrastructure failures (spawn errors, or the DB being unavailable) against the global breaker, or key the breaker by repo plus scanner.

<sub>AI review (Sol + Opus agree) · `ocr.bug` · fp `4802c37355b0d150` · reply to discuss or mark false positive</sub>

---

## Sticky summary comment

<!-- bb:summary -->
## 🐝 Bumblebee review

**Gate: ✅ success** · head `2eacd3c` · policy `2026-11-20.1`

### Security scanners
| scanner | result | findings | time |
|---|---|---|---|
| betterleaks | ✅ ok | 0 | 0.3s |
| opengrep | ✅ ok | 0 | 1.2s |
| ruff | ✅ ok | 9 | 0.1s |
| hadolint | ✅ ok | 11 | 0.3s |
| fallow | ✅ ok | 139 | 2.0s |

### AI review
3 reviewer(s), 220 finding(s)
Large PR: reviewed in 9 areas (`src` 11 files ~1503 lines, `src/checks + src/cli.ts + src/config + 3 more` 8 files ~1488 lines, `src` 8 files ~1463 lines, `src` 9 files ~1434 lines, `src` 8 files ~1401 lines, `src/checks + docs/checks.md + docs/scanners.md + 1 more` 7 files ~1459 lines, `src/admin + src/agents + rules/opengrep` 10 files ~1454 lines, `src/agents + src/atlas + src/checks + 9 more` 18 files ~1311 lines, `src` 4 files ~516 lines).
Opus checked 229 claim(s) from OCR, checks and linters against the code: 204 confirmed, 12 unverified, 13 refuted with quotes.
Opus independent review (9 areas): 55 finding(s), 32 also reported by OCR.
197 duplicate finding(s) merged across reviewers.

<details><summary>Worth a look (150)</summary>

- **S607: Starting a process with a partial executable path** · `src/checks/design/jev.py:115` · scanner:ruff · unverified
- **fallow: high cyclomatic complexity (publish 91, aggregate 73, renderSummary 52, …)** · `src/durable/tasks/review.ts:426` · scanner:fallow · reported, low
- **fallow: duplicated blocks (socket framing, reply/review/verify helpers)** · `src/admin/login.ts:17` · scanner:fallow · reported, low
- **spike:durable and check point at a spikes/ directory that doesn't exist** · `package.json:12` · ai:ocr · confirmed, medium
- **bin entry src/cli.ts has no Node shebang** · `package.json:44` · ai:ocr · confirmed, medium
- **.gitignore ignores only `.env`, not `.env.*` variants** · `.gitignore:4` · ai:ocr · confirmed, medium
- **.dockerignore misses gitignored data/ and .tools/** · `.dockerignore:4` · ai:ocr · confirmed, medium
- **Runtime image ships the dev dependency tree** · `Dockerfile:100` · ai:ocr · confirmed, medium
- **Malformed JSON on the admin/login sockets throws uncaught and can crash the server or CLI** · `src/admin/login.ts:25` · ai:ocr · confirmed, low
- **Existing socket directory permissions are not enforced before binding** · `src/admin/socket.ts:18` · ai:ocr · confirmed, medium
- **CLI socket clients hang when the server closes without replying** · `src/admin/login.ts:95` · ai:ocr · confirmed, medium
- **Admin socket buffers input without a limit and runs unbounded concurrent handlers** · `src/admin/socket.ts:24` · ai:ocr · confirmed, low
- **Static reconcile delivery IDs suppress repeated transitions within inbox TTL** · `src/server.ts:236` · ai:ocr · confirmed, low
- **Reconcile fast path ignores base and metadata drift** · `src/server.ts:217` · ai:ocr · confirmed, medium
- **Stale GitHub listing can overwrite a newer webhook-applied head** · `src/server.ts:216` · ai:ocr · confirmed, medium
- **Listing failure treated as empty, triggering per-PR fallback fetches** · `src/server.ts:211` · ai:ocr · confirmed, medium
- **Reconcile drops route effects such as draft neutral checks** · `src/server.ts:241` · ai:ocr · confirmed, medium
- **Healthz returns HTTP 200 with ok:false while closing** · `src/server.ts:170` · ai:ocr · confirmed, low
- **Shutdown closes harness and exits without draining in-flight requests** · `src/server.ts:187` · ai:ocr · confirmed, medium
- **`stat` follows symlinks and this check accepts directories as well as files.** · `src/scanners/opengrep.ts:57` · ai:ocr · unverified
- **git ls-tree/ls-files output parsed without -z, so quoted paths are mishandled** · `src/scanners/osv.ts:100` · ai:ocr · confirmed, low
- **Non-numeric max_severity gives NaN CVSS marked as known severity** · `src/scanners/osv.ts:177` · ai:ocr · confirmed, low
- **Baseline scanner error silently treated as empty baseline** · `src/scanners/advisory.ts:82` · ai:ocr · confirmed, medium
- **Hadolint nonzero exit with empty stdout reported as clean** · `src/scanners/advisory.ts:176` · ai:ocr · confirmed, medium
- **Concurrent head/base runs rewrite the same scratch config file** · `src/scanners/advisory.ts:137` · ai:ocr · confirmed, medium
- **Nested ternaries the checklist asks to replace (advisory, opengrep, consolidate, jev.ts, router)** · `src/scanners/advisory.ts:238` · ai:ocr · unverified
- **Timeout or signal kill is reported as exit code 1** · `src/scanners/types.ts:66` · ai:ocr · confirmed, medium
- **File-backed compose secrets with mode 0600 are unreadable by UID 10001** · `Dockerfile:111` · ai:ocr · confirmed, medium
- **Dead or ineffective entries in the scanner policy table** · `src/scanners/policy.ts:41` · ai:ocr · confirmed, low
- **This drops the provider's per-prompt signal and only listens for socket cancellation.** · `src/admin/login.ts:64` · ai:ocr · unverified
- **No instance lock: a second server shares SQLite and takes over sockets** · `src/server.ts:112` · ai:ocr · confirmed, medium
- **Changed BB_RECONCILE_MS ignored after restart; old interval persisted** · `src/server.ts:130` · ai:ocr · confirmed, medium
- **Repair can free the slot of a review created between inspect() and the SlotsDoc read** · `src/server.ts:203` · ai:ocr · confirmed, medium
- **Reconciled merges record the PR head SHA as the merge commit** · `src/server.ts:268` · ai:ocr · confirmed, medium
- **Evidence check reads uncontained paths before checking for a read span** · `src/agents/evidence.ts:85` · ai:ocr · confirmed, low
- **Quote check ignores the cited line range and output truncation** · `src/agents/evidence.ts:87` · ai:ocr · confirmed, medium
- **Rate-limited provider in `tried` hides its cooldown retryAt** · `src/agents/subagent.ts:53` · ai:ocr · confirmed, medium
- **Confirmed verdicts are accepted without any checked evidence** · `src/agents/verify.ts:288` · ai:ocr · confirmed, medium
- **Hunter marks findings confirmed using quotes from unrelated files** · `src/agents/hunt.ts:249` · ai:ocr · confirmed, medium
- **maxInline cap demotes groups whose floor came from a merged member** · `src/agents/consolidate.ts:238` · ai:ocr · confirmed, medium
- **Same-fingerprint findings grouped together self-merge and both get hidden** · `src/agents/consolidate.ts:221` · ai:ocr · confirmed, medium
- **For ordinary AI findings, this lets the consolidator promote an explicitly unverified claim to inline; the missing-ID fallback can do the…** · `src/agents/consolidate.ts:209` · ai:ocr · unverified
- **Area workers keep running after Promise.all rejects** · `src/agents/hunt.ts:184` · ai:ocr · confirmed, medium
- **Invalid BB_HUNT_PARALLEL starts zero workers but reports done** · `src/agents/hunt.ts:142` · ai:ocr · confirmed, low
- **Failed lead reset is ignored, and new leads never get the ledger** · `src/agents/lead.ts:134` · ai:ocr · confirmed, medium
- **Hunter prompt asks for code mode scripts when code mode is off** · `src/agents/hunt.ts:115` · ai:ocr · confirmed, low
- **Omitted claim IDs in submit_checks silently pass through unverified** · `src/agents/verify.ts:279` · ai:ocr · confirmed, medium
- **Size guard rejects large files even when a line range is given** · `src/agents/tools.ts:96` · ai:ocr · confirmed, low
- **Caddy and healthcheck hard-code port 3000 despite configurable BB_PORT** · `deploy/Caddyfile:8` · ai:ocr · confirmed, low
- **Renamed files lose their baseline, so existing findings block** · `src/scanners/opengrep.ts:61` · ai:ocr · confirmed, medium
- **MANIFEST allowlist leaves out lockfiles osv-scanner supports** · `src/scanners/osv.ts:134` · ai:ocr · confirmed, medium
- **Base and head scans share a mutable DB dir during refresh** · `src/scanners/osv.ts:157` · ai:ocr · confirmed, low
- **lineAt re-reads the whole file for every finding** · `src/scanners/advisory.ts:42` · ai:ocr · confirmed, medium
- **Scan phase drops the abort signal, so superseded reviews keep scanning** · `src/scanners/registry.ts:86` · ai:ocr · confirmed, medium
- **One failing installationRepos call aborts the whole reconcile pass** · `src/server.ts:209` · ai:ocr · confirmed, medium
- **Reconciler never prunes worktrees; Workspace.prune is never called** · `src/server.ts:120` · ai:ocr · confirmed, medium
- **Closed-PR sweep scans every catalog key once per repository** · `src/server.ts:245` · ai:ocr · confirmed, medium
- **Unused code: server.ts imports and durable/util.ts `toJson`** · `src/server.ts:5` · ai:ocr · confirmed, low
- **Merged deterministic finding displaces its AI keeper in location dedupe** · `src/agents/consolidate.ts:221` · ai:ocr · confirmed, medium
- **Consolidator rank is stored but never used to order comments** · `src/agents/consolidate.ts:266` · ai:ocr · confirmed, medium
- **Single-area incremental hunt gets the full PR diff, not the delta** · `src/agents/hunt.ts:192` · ai:ocr · confirmed, medium
- **Lead receives only git diff --stat, not the actual changes** · `src/agents/lead.ts:164` · ai:ocr · confirmed, medium
- **Ownerless lead conversation leaks when the first turn fails** · `src/agents/lead.ts:111` · ai:ocr · confirmed, medium
- **Memo key ignores the provider, so reruns reuse a mismatched conversation** · `src/agents/subagent.ts:71` · ai:ocr · confirmed, medium
- **grep skips hidden and gitignored tracked files** · `src/agents/tools.ts:120` · ai:ocr · confirmed, medium
- **Rerun threshold counts grep/list_files calls, not actual reads** · `src/agents/verify.ts:254` · ai:ocr · confirmed, medium
- **Displayed refutation quote may be an unrelated valid quote** · `src/agents/verify.ts:307` · ai:ocr · confirmed, low
- **Index build memory is unbounded; cache reads fan out over every chunk** · `src/index/embed.ts:136` · ai:ocr · confirmed, low
- **Concurrent snapshot builds for one repo race on shared temp files** · `src/index/embed.ts:149` · ai:ocr · confirmed, medium
- **Concurrent graph cache writes race and drop all Atlas context** · `src/atlas/context.ts:23` · ai:ocr · confirmed, medium
- **Embedding responses and cache entries are used without validation** · `src/index/embed.ts:95` · ai:ocr · confirmed, low
- **Declarations over 120 lines lose their tail from the index** · `src/index/embed.ts:41` · ai:ocr · confirmed, medium
- **Side-effect imports and `from . import x` submodules are missed** · `src/atlas/structure.ts:11` · ai:ocr · confirmed, medium
- **Prototype keys like `constructor` crash whoUses on the plain-object graph** · `src/atlas/structure.ts:156` · ai:ocr · confirmed, low
- **200-PR history cap uses insertion order, not recency** · `src/atlas/context.ts:39` · ai:ocr · confirmed, medium
- **A waiver lets a finding stand without blocking; it does not mean the finding was suppressed or was a false positive.** · `src/atlas/history.ts:62` · ai:ocr · unverified
- **Secret scan log-opts skip merge-commit diffs** · `src/scanners/betterleaks.ts:33` · ai:ocr · confirmed, medium
- **Any git show failure is treated as a missing baseline file** · `src/scanners/opengrep.ts:62` · ai:ocr · confirmed, low
- **Baseline key uses whole matched lines, so trivial edits re-flag findings** · `src/scanners/opengrep.ts:83` · ai:ocr · confirmed, medium
- **Exit 128 is treated as clean even when manifests were exported** · `src/scanners/osv.ts:85` · ai:ocr · confirmed, medium
- **node_modules substring filter skips lockfiles in similarly named directories** · `src/scanners/osv.ts:102` · ai:ocr · confirmed, low
- **OSV scanner ignores the repo's osv-scanner.toml from base** · `src/scanners/osv.ts:155` · ai:ocr · confirmed, medium
- **MEDIUM-confidence pickle rule can block PRs despite the HIGH-only policy** · `src/scanners/policy.ts:37` · ai:ocr · confirmed, medium
- **Scanner scratch dirs next to the worktree are never cleaned up** · `src/scanners/registry.ts:62` · ai:ocr · confirmed, medium
- **Relative BB_TOOLS_DIR resolves differently in existsSync and execFile** · `src/scanners/registry.ts:27` · ai:ocr · confirmed, low
- **Fallow scanner exports merge-base files it never reads** · `src/scanners/advisory.ts:264` · ai:ocr · confirmed, medium
- **`execFile` can buffer up to 256 MiB on each output stream for each child.** · `src/scanners/types.ts:52` · ai:ocr · unverified
- **Single-area hunt includes excluded and generated files** · `src/agents/hunt.ts:176` · ai:ocr · confirmed, medium
- **Per-area findings cap is keyed on non-unique area names** · `src/agents/hunt.ts:268` · ai:ocr · confirmed, medium
- **Lead turns never call admission.report, so no budget or cooldown tracking** · `src/agents/lead.ts:175` · ai:ocr · confirmed, medium
- **In-process cooldown sleep ignores runtime.signal abort** · `src/agents/subagent.ts:60` · ai:ocr · confirmed, medium
- **report_findings ends the turn even when findings were rejected** · `src/agents/tools.ts:217` · ai:ocr · confirmed, medium
- **Preserve whitespace inside evidence quotes.** · `src/agents/evidence.ts:41` · ai:ocr · unverified
- **Unverified and refuted verdicts still override severity** · `src/agents/verify.ts:300` · ai:ocr · confirmed, medium
- **A worse retry result replaces the first attempt unconditionally** · `src/agents/verify.ts:257` · ai:ocr · confirmed, medium
- **Unanchorable keeper turns an inline group into summary-only** · `src/agents/consolidate.ts:205` · ai:ocr · confirmed, medium
- **Candidate text comes from the PR checkout, not the indexed revision** · `src/checks/design/task.ts:111` · ai:ocr · confirmed, medium
- **Empty native search result path omits `errors`, causing KeyError** · `src/checks/design/jev.py:412` · ai:ocr · confirmed, medium
- **Native Jev engine failures skip the documented lexical fallback** · `src/checks/design/jev.py:621` · ai:ocr · confirmed, medium
- **jgrep scans excluded paths; excludes are applied only after** · `src/checks/design/jev.py:656` · ai:ocr · confirmed, medium
- **Quota-limited partial OCR results are used instead of retried** · `src/review/ocr-review.ts:100` · ai:ocr · confirmed, medium
- **Malformed OCR JSON throws outside the error handlers** · `src/review/ocr-review.ts:99` · ai:ocr · confirmed, low
- **Head-SHA and base-SHA graph requests evict each other from the cache** · `src/atlas/context.ts:15` · ai:ocr · confirmed, medium
- **Noisy-rule threshold is compared against the rounded rate** · `src/atlas/history.ts:76` · ai:ocr · confirmed, low
- **TS_IMPORT lazy scan can be quadratic on quote-free text** · `src/atlas/structure.ts:11` · ai:ocr · confirmed, low
- **Alias resolution uses first matching prefix, not most specific** · `src/atlas/structure.ts:56` · ai:ocr · confirmed, medium
- **One sequential git process per source file, blob size checked after read** · `src/atlas/structure.ts:118` · ai:ocr · confirmed, medium
- **Go imports of the module root package are ignored** · `src/atlas/structure.ts:134` · ai:ocr · confirmed, medium
- **Embedding fetch has no timeout or cancellation** · `src/index/embed.ts:89` · ai:ocr · confirmed, low
- **Successful embedding batches are discarded when a later batch fails** · `src/index/embed.ts:138` · ai:ocr · confirmed, medium
- **Vector cache grows without bound; snapshot pruning never evicts it** · `src/index/embed.ts:74` · ai:ocr · confirmed, medium
- **Brute-force scoring and full sort block the event loop per query** · `src/index/embed.ts:200` · ai:ocr · confirmed, medium
- **BB_DEV_CONFIG_DIR in production replaces base-branch .bumblebee policy** · `src/config/repo-config.ts:99` · ai:ocr · confirmed, medium
- **Unmatched '{' in a glob sends globToRegExp into an infinite loop** · `src/config/repo-config.ts:161` · ai:ocr · confirmed, low
- **Check with missing rule file silently runs as an LLM check** · `src/config/repo-config.ts:128` · ai:ocr · confirmed, medium
- **loadConfig errors bypass the startup error handler** · `src/main.ts:6` · ai:ocr · confirmed, medium
- **Dry run leaks data dir and reuses stale worktrees across runs** · `src/dryrun.ts:82` · ai:ocr · confirmed, medium
- **Harness not closed when dry run throws before completion** · `src/dryrun.ts:154` · ai:ocr · confirmed, medium
- **`--at` silently ignored in `--local` mode but shown in report** · `src/dryrun.ts:91` · ai:ocr · confirmed, low
- **CLI reads secret files at import, which breaks status and login** · `src/cli.ts:13` · ai:ocr · confirmed, medium
- **Review arg parsing takes option values as the PR and drops missing values** · `src/cli.ts:52` · ai:ocr · confirmed, medium
- **`--at` SHA not checked for reachability from the PR head** · `src/dryrun.ts:99` · ai:ocr · confirmed, low
- **--json output mixes with pino logs on stdout** · `src/cli.ts:85` · ai:ocr · confirmed, medium
- **Publish checks supersession only once, before its shared GitHub writes** · `src/durable/tasks/review.ts:577` · ai:ocr · confirmed, medium
- **Review command path skips authorIsBot guard used by other comment paths** · `src/durable/router.ts:133` · ai:ocr · confirmed, low
- **Crash between posting a reply and memoizing it double-posts** · `src/durable/tasks/reply.ts:85` · ai:ocr · confirmed, low
- **Asks queued while paused are never drained by repair or reconcile** · `src/durable/router.ts:334` · ai:ocr · confirmed, medium
- **Priority burst counter resets every kick, so normal reviews can starve** · `src/durable/router.ts:198` · ai:ocr · confirmed, medium
- **Check Run ID is lost if the task is interrupted before saveWork** · `src/durable/tasks/review.ts:319` · ai:ocr · confirmed, low
- **Reply checkout runs merge-base against an unfetched base SHA** · `src/durable/tasks/reply.ts:181` · ai:ocr · confirmed, medium
- **Python suffix fallback runs before the exact package `__init__.py` check** · `src/atlas/structure.ts:89` · ai:ocr · confirmed, medium
- **Go import regex skips import specs that have trailing comments** · `src/atlas/structure.ts:13` · ai:ocr · confirmed, medium
- **Embedding batches ignore the per-request token limit** · `src/index/embed.ts:84` · ai:ocr · confirmed, low
- **Design check accepts Go files, but extract finds no Go symbols** · `src/checks/design/jev.py:318` · ai:ocr · confirmed, medium
- **Explicit file roots and symlinks bypass excludes and repo containment** · `src/checks/design/jev.py:374` · ai:ocr · confirmed, medium
- **rg omits the filename for a single file root, so all matches are dropped** · `src/checks/design/jev.py:577` · ai:ocr · confirmed, medium
- **Native search ignores the question cap when sentences exceed max_questions** · `src/checks/design/jev.py:414` · ai:ocr · confirmed, low
- **Missing structure answer makes design triage skip review** · `src/checks/design/jev.ts:82` · ai:ocr · confirmed, low
- **No-source-files skip happens after triage, index build and admission** · `src/checks/design/task.ts:296` · ai:ocr · confirmed, medium
- **A semantic search error aborts design_search before the literal grep** · `src/checks/design/task.ts:103` · ai:ocr · confirmed, medium
- **PR filenames are read as Git pathspecs, not literal paths** · `src/checks/design/task.ts:298` · ai:ocr · confirmed, low
- **OCR subprocess ignores the review task's abort signal** · `src/review/ocr-review.ts:86` · ai:ocr · confirmed, medium
- **Cross-tool dedupe losers that are deterministic are still posted** · `src/review/aggregate.ts:116` · ai:hunt · unverified
- **Area packing can exceed maxAreas** · `src/review/areas.ts:165` · ai:hunt · confirmed, medium
- **Stale-lock takeover can delete another process's fresh lock** · `src/models/credential-store.ts:114` · ai:hunt · confirmed, medium
- **design_screen always shells out to jev.py; the TS port and BB_JEV_IMPL are unused** · `src/checks/design/jev.ts:128` · ai:hunt · confirmed, medium
- **Documented check `model: fast | deep` is ignored** · `docs/checks.md:10` · ai:hunt · confirmed, medium
- **go.exec-shell blocks literal exec.CommandContext shell commands** · `rules/opengrep/bumblebee-blocking.yml:134` · ai:hunt · confirmed, medium
- **yaml-unsafe-load blocks safe loaders passed positionally** · `rules/opengrep/bumblebee-blocking.yml:96` · ai:hunt · confirmed, medium
- **Docs say 12 curated rules; ruleset has 13** · `docs/scanners.md:12` · ai:hunt · confirmed, low

</details>

<details><summary>Refuted by Opus (13)</summary>

- **S110: `try`-`except`-`pass` detected, consider logging the exception** · `src/checks/design/jev.py:119` · scanner:ruff · not_a_defect: src/checks/design/jev.py:114     try:
        out = subprocess.run(["fish", "-c", "echo $TYPESAFE_API_KEY"], capture_output=True, text=True, timeout=5)
- **S310: Audit URL open for permitted schemes. Allowing use of `file:` or custom schemes is often unexpected.** · `src/checks/design/jev.py:137` · scanner:ruff · not_a_defect: src/checks/design/jev.py:85 API = os.environ.get("TYPESAFE_BASE_URL", "https://api.typesafe.ai").rstrip("/") + "/v1/systemone"
- **S310: Audit URL open for permitted schemes. Allowing use of `file:` or custom schemes is often unexpected.** · `src/checks/design/jev.py:143` · scanner:ruff · not_a_defect: src/checks/design/jev.py:85 API = os.environ.get("TYPESAFE_BASE_URL", "https://api.typesafe.ai").rstrip("/") + "/v1/systemone"
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:190` · scanner:ruff · not_a_defect: src/checks/design/jev.py:189 def run(cmd: list[str], cwd: Path | None = None, env: dict | None = None) -> str:
    p = subprocess.run(cmd, cwd=cwd, capture_outp
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:458` · scanner:ruff · not_a_defect: src/checks/design/jev.py:455     cmd = ["jgrep", "--json", "-t", str(threshold), "--concurrency", "4", "--rate", "6", "--retries", "6", sentence, *roots]
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:509` · scanner:ruff · not_a_defect: src/checks/design/jev.py:509         p = subprocess.run([CK, "--index", "--model", CK_MODEL, "-q", "."], cwd=mirror, capture_output=True, text=True, timeout=Non
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:519` · scanner:ruff · not_a_defect: src/checks/design/jev.py:517     cmd = [CK, "--sem", "--jsonl", "--scores", "--full-section", "-q", "--threshold", "0", "--topk", str(topk), sentence, "."]
- **S603: `subprocess` call: check for execution of untrusted input** · `src/checks/design/jev.py:801` · scanner:ruff · not_a_defect: src/checks/design/jev.py:801     p = subprocess.run([CK, "--version"], capture_output=True, text=True)
- **Replace the nested ternary with guard clauses so the security, opt-in, and default-enabled cases are explicit.** · `src/scanners/registry.ts:41` · ai:ocr · not_a_defect: src/scanners/registry.ts:41 return all.filter((s) =>
		s.security
			? true
			: OPT_IN_SCANNERS.has(s.name)
				? settings.enabled?.[s.name] === true
				: set
- **If `startServer` receives an admin socket path that doesn't end in `admin.sock`, `replace` returns the admin path unchanged.** · `src/server.ts:165` · ai:ocr · handled_at: src/config/env.ts:67 			adminSocket: `${d}/run/admin.sock`,
- **The outbox currently captures review writes, but this fallback gives any caller of `services().github()` the real mutation methods and ra…** · `src/dryrun.ts:103` · ai:ocr · handled_at: src/durable/tasks/review.ts:148 gh: s.dryRun ? dryRunPort(s) : s.github(input.installationId),
- **`dryRun()` replaces this singleton and never restores it.** · `src/runtime.ts:30` · ai:ocr · not_a_defect: src/cli.ts:57 const { dryRun } = await import("./dryrun.ts");
- **A custom HTTP(S) clone URL still gets the GitHub token: review preparation calls `gh.token()` and Git attaches it as an Authorization hea…** · `src/dryrun.ts:100` · ai:ocr · handled_at: src/cli.ts:63 const { capture, result } = await dryRun(pr, {
				showPrompt: args.includes("--show-prompt"),
				noAi: args.includes("--no-ai"),
				...(at ? { 

</details>

### Design
### [Depth] src/review/gate.ts:L18

**What:** The gate has two interfaces for deterministic producers: scanners supply completion and findings, while focused checks supply findings only.

**Evidence:** `src/review/checks.ts:83–107` records ast-grep failures in a display list and blocking policy on individual findings. `src/durable/tasks/review.ts:437` passes only those findings to the gate. `docs/checks.md:21–22` describes a blocking focused check as gating like a security scanner.

**Why it hurts:** The interface loses the distinction between an applicable check that completed with no findings and one that produced no findings because it did not complete. A change to completion policy has to be coordinated across the runner, task, and gate.

**Principle:** Information leakage (APoSD ch. 5).

**Deeper shape:** Have both runners emit a gate record per applicable deterministic producer. The gate owns the decision about which completion states fail; advisory and model outcomes remain separate.

```ts
type GateSource = {
  origin: string;
  required: boolean;
  completion: Completion;
  findings: readonly Finding[];
};
declare function computeGate(sources: readonly GateSource[], ledger: Ledger): GateResult;
// Refactoring: Introduce Parameter Object
```

**Cost:** medium — replace the special-case findings input and adapt both runners.

### [Reuse] src/checks/design/task.ts:L269

**What:** Design, replies, and ordinary subagents each implement the same task-owned conversation lifecycle.

**Evidence:** `src/agents/subagent.ts:71–112` and `src/durable/tasks/reply.ts:190–247` repeat memoized creation, configuration, repository binding, admission, stable submission, and cleanup. Design uses the same sequence at `src/checks/design/task.ts:269–337`, with a different result collector.

**Why it hurts:** Changes to resume, cancellation, or binding lifetime have three homes. Role selection and output interpretation differ, but the lifecycle does not.

**Principle:** Structural duplication counts even when text differs (Fowler, *Refactoring*, “Duplicated Code”).

**Deeper shape:** **Converge** on a task-owned turn module that manages the conversation and scopes the result binding. Pass configuration and a binding callback; keep role-specific retry and result policy in the callers. The ownerless lead conversation is not a caller.

```ts
declare function runTaskTurn<T>(
  runtime: TaskRuntime, turn: TaskTurnSpec,
  bindResult: (id: ConversationId) => ScopedResult<T>, context: Context,
): Promise<{ turn: TurnResult; output: T; usage: Usage }>;
// Refactoring: Extract Function
```

**Cost:** medium — migrate three callers while preserving their stable request keys.

### [Seam placement] src/durable/tasks/review.ts:L148

**What:** Dry-run write substitution lives inside the review task rather than at the existing `GitHubPort` seam.

**Evidence:** `src/dryrun.ts:90–120` installs the token-backed or local port; `publisherFor` in `review.ts:143–162` swaps in a second adapter, while thread lookup at `:476–479` and check cleanup at `:632–643` each handle dry-run separately. `src/github/client.ts:51–112` already defines the interface they use.

**Why it hurts:** Every new task write needs a separate decision about preview behavior. The recording adapter also recreates its in-memory state whenever a publisher is constructed, so adapter lifetime follows phase construction rather than the dry run.

**Principle:** A seam is where behaviour can change without editing in place (WELC ch. 4).

**Deeper shape:** Install one recording adapter per dry run. It delegates remote metadata reads and owns simulated publication state. Use the installed port for publishers, thread lookup, and check cleanup; keep prompt capture separate.

```ts
declare function recordingGitHubPort(reads: GitHubPort, sink: CaptureSink): GitHubPort;
// Refactoring: Move Function
```

**Cost:** medium — move the existing adapter and remove task-level GitHub mode checks.

### [Composition] src/durable/tasks/review.ts:L368

**What:** The durable task knows the internal stage order of both review variants and makes publication reconstruct the funnel result.

**Evidence:** `src/review/funnel.ts:177–204` already owns consolidation and final placement, but the task assembles the consolidation pool at `review.ts:383–400` and reapplies funnel logic to raw results at `:439–449`. The legacy branch at `:403–423` already has a different flow through `aiReview` and the lead pass.

**Why it hurts:** Changing which sources are verified, consolidated, or published requires edits in both the variant and the durable task. Publication has to know how to finish one variant instead of consuming a completed result.

**Principle:** Prefer composition over inheritance and over flags (POODR ch. 8; Fowler, *Refactoring*, “Flag Argument”).

**Deeper shape:** Select the funnel or legacy function once. Each returns finalized presentation findings and coverage, plus any raw deterministic results contributed by focused checks. The task retains checkpoints, gate evaluation, and publication without knowing the variant's stages.

```ts
type AnalyzeReview = (input: AnalysisInput, context: Context) => Promise<ReviewAnalysis>;
declare const funnelAnalysis: AnalyzeReview;
declare const legacyAnalysis: AnalyzeReview;
// Refactoring: Replace Conditional with Polymorphism
```

**Cost:** medium — move the two existing flows and replace the funnel-specific saved fields with their common result.

### [Seam placement] src/github/learnings.ts:L19

**What:** `proposeLearning` accepts `GitHubPort` but requires the concrete adapter's raw client.

**Evidence:** `src/github/client.ts:114–122` publicly exposes Octokit for this call, and `src/durable/tasks/reply.ts:271–282` hands the module whatever `GitHubPort` was installed. An adapter satisfying the declared interface has no way to support that call.

**Why it hurts:** Callers and test adapters have to know an undeclared concrete requirement. Changes to the GitHub client also reach branch, contents, and PR handling outside the adapter.

**Principle:** Depend on abstractions you own, not concrete externals (POODR ch. 3).

**Deeper shape:** Give the reply task a typed learning-proposal capability. Build the GitHub adapter for it alongside `OctokitPort`, and remove the raw client property and unchecked cast.

```ts
type ProposeLearning = (repo: RepoRef, lesson: LearningProposal) => Promise<string>;
// Refactoring: Introduce Parameter
```

**Cost:** small — one production call site and one raw client escape hatch.

### [Seam placement] src/checks/design/task.ts:L233

**What:** The design task selects a classifier implementation for triage but owns a separate, hard-wired choice for screening.

**Evidence:** `src/checks/design/task.ts:145–163` calls the Python subprocess for screening, while `:200–207` provides an unused TypeScript screening helper and `:232–241` switches triage. `src/checks/design/CALIBRATION.md:26` describes the switch as covering both operations.

**Why it hurts:** Selecting or calibrating one implementation requires understanding two independent call paths and which argument conversions each performs. The caller can't select a coherent pair of operations at one seam.

**Principle:** Pull complexity downward (APoSD ch. 8).

**Deeper shape:** Resolve one classifier adapter for the run and pass it to triage and the screening tool. Keep subprocess argument and TypeScript input conversion inside their respective adapters; remove the disconnected screen helper.

```ts
interface DesignClassifier {
  triage(input: TriageInput): Promise<TriageResult>;
  screen(input: ScreenInput): Promise<ScreenResult>;
}
// Refactoring: Move Function
```

**Cost:** small — both implementations exist; unify selection and adapt the two call sites.

### Findings
40 new inline comment(s) this run · 388 open · 348 below threshold

<sub>Cost: 16,209,523 tokens · ~$20.392 list-price · ocr/gpt-6.2-sol, claude-code/claude-opus-5-5</sub>
<sub>Reviewed: `2eacd3c` · run 1.12</sub>
<!-- bb:run=1.12 -->