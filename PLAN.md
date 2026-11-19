# Bumblebee: self-hosted AI PR review on pi-durable

## Context

We want an internal GitHub App that reviews every PR across fewer than 50 company repos (TS/JS, Python, Go, Terraform, Dockerfiles). It posts inline comments, a summary, and a Check Run. It must:

- run on one VM under docker-compose;
- use the AI subscriptions we already pay for (ChatGPT/Codex, Claude Max/Team), with API keys as a fallback;
- combine **deterministic scanners** with an **AI general review**;
- run **per-repo markdown "focused checks"**, each checking one thing only.

Triggers:
- PR opened or ready for review;
- an incremental re-review on every push;
- an `@bumblebee review` comment;
- a reply in one of the bot's review threads (conversational).

Gating: only high-severity *deterministic* findings (CVEs, secrets, SAST errors) can fail the check. AI findings never block. v1 has no dashboard: GitHub is the UI, and we keep logs plus SQLite.

The folder starts empty. This is a fresh TypeScript project.

> Plan v5: incorporates review round 1 (Sol 6.1 high + Fable 5.2 medium) and the user's decisions on it.

## Key research findings (why the plan looks like this)

**pi-durable 1.5.2** (`@earendil-works/pi-durable`, experimental, so pin exact versions) fits this job well:

- `Harness.open(openNodeSqliteStorage(...), { models, registry, env })`. One process owns the SQLite file. Crash-safe: work resumes from the last checkpoint and model requests are retried.
- `defineTask` phases, child tasks (`allSettled` / `failFast`), `sleepUntil`, and **signals** (`defineSignal` + `harness.signal(taskId, …)`). Webhook events map directly onto signals. A long-lived per-PR task sleeps until a push, a command, or a reply arrives.
- Subagents: `tx.createConversation({ ownership: { kind: "task", taskId } })` plus `configure(...)` with a model and extensions per child. This is how we fan out per-file-group reviewers and per-check reviewers.
- `defineTool` `parameters` (pi-schema) validates the model's `report_findings` arguments. `structuredOutputSchema` only types a tool's *returned* value for programs.
- `requestId` makes `submit` idempotent, which matters for webhook redelivery.
- `harness.usage()` gives cost per model, `onReport` reports faults, and `NodeExecutionEnv({ cwd })` handles the per-worktree environment.

**Model access**
- `openai-codex` (ChatGPT plan OAuth) is built into pi-ai (`openaiCodexProvider`, `openaiCodexOAuth`). OpenAI explicitly allows third-party harnesses to use it. **Primary.**
- Claude goes through **`earendil-works/pi-claude-code`** (your choice). `createClaudeCodeProvider()` returns a plain pi-ai `Provider` that routes requests through `claude -p`, so it draws on subscription limits. It has a built-in guard: a turn that would bill as overage fails unless `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` is set.
  - It is not on npm, so we use a git dependency pinned to a commit.
  - It ships `.ts` sources, so we run Node with type stripping or bundle it with tsdown.
  - It needs the `claude` CLI logged in (`CLAUDE_CONFIG_DIR` on a volume).
  - ⚠ Its future is uncertain: Anthropic paused, but has not cancelled, a change to how `claude -p` is billed.
- Fallback is an `anthropic` / `openai` API key. Max and Team plans now include monthly API credits for a Console key.

**OCR (alibaba/open-code-review, Apache-2.0, `@alibaba-group/open-code-review` 1.13.x)**
- Native `ocr review` calls the model itself and needs an API endpoint, so it can't use our subscriptions.
- **Delegation mode** fits instead. `ocr delegate preview --format json` returns the filtered reviewable files, and `ocr delegate rule --format json <paths>` returns the matching rules grouped by content. That gives us OCR's file selection, secret-path exclusion, built-in language rulesets, and per-repo `.opencodereview/rule.json`.
- Our pi-durable subagents then do the actual LLM review.
- Keep `ocr review --format json` behind a flag for when an API key is configured.

**Scanner lineup**

| Tool | When | Blocks? |
|---|---|---|
| **osv-scanner v2** | lockfile/manifest changed; base vs head diff of vulns (new only) | High/Critical |
| **betterleaks** (Gitleaks author's successor; gitleaks as fallback) | always, on the PR commit range | yes |
| **opengrep** (LGPL Semgrep CE fork, Semgrep-compatible rules) | any code change; rulesets per language | `ERROR` only |
| **fallow audit** (MIT) | JS/TS changed; changed-files gate: dead code, complexity, duplication | no (advisory) |
| **ruff `S` + `B` rules** | Python changed (faster superset of most bandit checks) | no |
| **govulncheck** | Go changed (reachability-aware CVEs) | High/Critical |
| **checkov** (+ optionally tflint) | `*.tf` changed | `HIGH`+ |
| **hadolint** | Dockerfile changed | no |
| **zizmor + actionlint** | `.github/workflows/**` changed | zizmor high |
| **ast-grep** | engine for deterministic focused checks (`rule:` in a check file) | per check |

Skipped on purpose:
- **Trivy**: its release infrastructure was compromised in March 2026. Checkov and osv-scanner cover the same ground for us.
- **reviewdog**: we post the comments ourselves.
- **Danger**: not needed.

Prior art to borrow ideas from:
- **Themis**: GitHub App, Codex/Claude subscriptions, repo doctrine in `.themis/`, a "learnings" memory.
- **Kodus**, **vercel-labs/openreview**.

## Review round 1 (Sol 6.1 high + Fable 5.2 medium): accepted changes

These override any conflicting text further down. The sections below get rewritten once the orchestration questions are settled.

- **Gate**:
  - computed from the **complete** current-head scanner results and scanner completion records, *before* diff filtering, suppression, grouping, or publication dedupe;
  - AI availability never changes it;
  - it blocks only on deterministic findings that are **new versus the merge-base**: base and head are scanned under the same DB snapshot and diffed by fingerprint;
  - each scanner gets a written severity policy (opengrep: a curated rule list; checkov: a curated check-ID list; govulncheck: new *reachable* vulns; osv: an explicit rule for unknown severity).
- **Check Run always completes**:
  - drafts get `neutral`;
  - bot PRs (dependabot/renovate) run the deterministic scanners and skip AI;
  - superseded runs are completed as `cancelled`;
  - add `merge_group` support if merge queues are used.
- **Waivers**:
  - only `@bumblebee waive <fp> <reason>`, from a **non-author with write access**, shown in the summary;
  - LLM-classified feedback is only a *proposal* and never exempts a security finding.
- **Authorization**: every model-triggering reply, suppression, and atlas mutation is checked for write access. Bot and self replies are ignored.
- **Trust boundary**: OCR rules (`--rule` with the base version) and every scanner config or ignore file (`.gitleaks.toml`, `.checkov.yml`, `ruff.toml`, `.semgrepignore`, …) come from **base**. Inline `nosec` / `gitleaks:allow` markers added by the PR are ignored.
- **Subscriptions**: unchanged by user decision. Codex OAuth is primary and pi-claude-code is the main Claude route, with the ToS and quota risk accepted knowingly.
  - Mitigations: a dedicated bot seat per provider where possible; a central admission controller per provider account (cooldown on 429, a breaker that remembers the reset time); the API-key fallback stays.
  - pi-claude-code respawns `claude` at tool boundaries, so measure spawns, tokens, and quota per review in M0.

## End-to-end flow (v5: after review round 1)

> Orchestration: a **per-PR state doc** ("notepad") plus **short tasks**. There are no long-lived per-PR or per-repo tasks.
> The **ledger doc is the truth**; the lead conversation is a rebuildable convenience.

### Durable building blocks (all in one Harness, one SQLite file)

| Thing | pi-durable primitive | Holds |
|---|---|---|
| `bb.prState` (one per PR) | `defineDoc`, scope Session, keyed `owner/repo#n` | `epoch`, `headSha`, `baseSha`, `baseRef`, `draft`, `generation` (incremented on every accepted head change), `activeReviewTaskId`, `pending` (at most one coalesced review request plus a FIFO of asks), `lastReviewedSha`, `leadConversationId`, `checkRunIds` |
| `bb.ledger` (one per PR) | `defineDoc`, history `latest` | every finding: fingerprint, origin (scanner/AI/check/design), path/side/range, status (`open`/`fixed`/`unknown`/`waived`/`suppressed`), GitHub comment and thread ids, the SHA it was first and last seen at, waiver info |
| `bb.inbox` (Session) | `defineDoc` | delivery ids already routed, with a TTL, so de-duplication happens **in the same commit** as routing |
| `bb.slots` (Session) | `defineDoc` | the review slots held (default 4) plus a waiting list, with commands first and a fairness cap |
| `bb.outbox` (one per review) | `defineDoc` | publication intents: one per GitHub write, with state `pending`/`done`/`unknown` and the resulting ids |
| `bb.repoState` (one per repo) | `defineDoc` | index SHA, atlas pending merges, `atlasTaskId` |
| Tasks | `defineTask`, short-lived | `bb.review`, `bb.reply`, `bb.scan`, `bb.check.*`, `bb.atlas.merge`, `bb.index.refresh` |

All our state lives in docs **inside pi-durable's storage**: no second SQLite connection and no `bb_` side tables. Analytics such as history stats are derived from docs and written by a task, or exported to a separate read-only file.

The CLI (`bumblebee login|status|review --dry-run`) talks to the running server over a **unix admin socket**. It never opens the storage itself, because pi-durable has no cross-process locking. `--dry-run` uses its own `MemoryStorage`.

Every task runs in a per-PR **system conversation** (`pr:<owner/repo#n>`), created on first sight, so tasks have an owner. Subagent conversations are owned by the task that spawns them.

### 0. Idle
- One container. Hono listens on `:3000` (`POST /webhooks`, `GET /healthz`, plus the admin socket).
- The Harness is open and `resume()` has been called. **No tasks are live.** Open PRs exist only as docs.
- **Reconciler** (a durable task that sleeps with `sleepUntil` every 15 min): it lists open PRs per installation and compares head SHAs with `bb.prState`, which repairs missed webhooks. It also finds Check Runs stuck `in_progress` with no live task, and slots held by dead tasks.
- **Nightly**: refreshes the scanner DBs (osv offline DB, govulncheck DB), keeping last-known-good snapshots and a maximum age. It also prunes worktrees and closed-PR transcripts past retention.

### 1. Webhook arrives (target: under 1 s)
1. Verify the HMAC on the raw body; on failure return 401.
2. Normalize the event. Use the payload only, with no API calls.
3. **One Harness commit**:
   - if the delivery id is already in `bb.inbox`, return 200 (GitHub redelivered it);
   - otherwise record it **in the same commit** as the routing below.
4. **Routing** (`reduce(prState, event)`; pure logic, unit-testable):
   - `opened`/`reopened`/`ready_for_review`/`synchronize`/`edited`(base changed): `generation++`, set `headSha` and `baseSha`, and set `pending.review = { generation, reason, scope }`. A newer push **replaces** an older pending one (coalescing). On `reopened`, `epoch++`.
   - Draft: complete a **neutral** Check Run ("draft, review on ready") and do nothing else.
   - Bot author (dependabot/renovate): `pending.review.aiEnabled = false`. Scanners still run.
   - `issue_comment` `@bumblebee review|waive|atlas|forget`: check permissions first (write access via `getCollaboratorPermissionLevel`, cached for 10 min). For `review`, `pending.review` gets priority.
   - A reply in a bot thread: ignored if the author is a bot or Bumblebee itself. Otherwise it is permission-checked (write access *or* the PR author for plain questions; write access for anything that mutates), and an ask is appended to `pending.asks`.
   - `closed`: mark closed. If `merged`, append to `bb.repoState.pendingMerges`.
   - `check_run.rerequested` (our App only): treated like `@bumblebee review`.
   - `merge_group`: run deterministic scanners on the group head and complete the check (only if merge queues are used).
5. In the same commit, **start the work** (`kick()`):
   - **if `activeReviewTaskId` is for an older generation**, `abortTask` it. Its abort handler completes its Check Run as `cancelled` and releases its slot;
   - if `pending.review` exists, no review is active, and a slot is free: create the `bb.review` task and set `activeReviewTaskId`. If no slot is free, add it to the `bb.slots` waiting list;
   - for each pending ask, create a `bb.reply` task. Replies don't need a review slot; they use the LLM admission controller.
6. Return 202.
   - From here on, the work is durable.
   - If the process dies before the commit, GitHub's redelivery (or the reconciler) brings the event back, because the delivery id was never recorded.

### 2. `bb.review` (short task; phases checkpointed)
- **debounce**: `sleepUntil(now + 60 s)`. A new push during this window aborts this task and starts a newer one, so bursts of pushes collapse into one review.
- **prepare**:
  1. Re-read `prState`. If `generation` changed, end as `superseded`.
  2. Fetch into the bare mirror (`refs/pull/n/head` + base). Creating the worktree is idempotent per `<pr>-<generation>`.
  3. Compute the merge-base, plus the diff with **both sides and renames**, to build the anchor map: RIGHT for added and context lines, LEFT for deleted lines, multi-line ranges validated within one hunk.
  4. Load **from base**: `.bumblebee/**`, `.opencodereview/rule.json` (passed via `--rule`), and every scanner config and ignore file. Inline `nosec`/`gitleaks:allow` markers added by the PR are ignored.
  5. Create the Check Run through the outbox, as in step 5 below.
- **scan** (child tasks, `allSettled`). Each scanner has a declared **scope** and **policy**:
  - secrets: the PR commit range;
  - SAST: changed files;
  - deps: base and head inventories under **one DB snapshot**, then diffed;
  - Go: the module graph;
  - IaC: the project directory.
  - Each run produces findings **plus a completion record** (`ok`, `tool_failed`, or `infra_unavailable`).
- **ai** (child tasks), see §3. Skipped when `aiEnabled` is false.
- **gate** (runs **before** any presentation filtering):
  - fail if any security scanner's completion is not `ok`, after one retry and subject to a breaker (fail closed);
  - fail if any **new versus merge-base** deterministic finding matches that scanner's blocking policy and is not waived;
  - otherwise success;
  - AI results never influence the gate.
- **aggregate** (presentation only):
  1. anchor each finding, or move it to the summary;
  2. dedupe across tools by fingerprint;
  3. diff against the ledger: new, still open, or now `fixed`/`unknown`;
  4. drop AI findings below `minSeverity`, and fingerprints suppressed on this PR;
  5. rank;
  6. group same-rule hits **within one hunk only**.
- **publish** (outbox, §5).
- **finish**: update `ledger` and `prState` (`lastReviewedSha`, `activeReviewTaskId = null`) **only if `generation` is still ours**, compare-and-set style. Release the slot, then call `kick()` for the next waiting review.
  - The abort handler does the same release and `kick()`, so slots never leak. The reconciler is the backstop.

### 3. AI review: the ledger is the truth, the lead is a projection
- **Deterministic fan-out by the task, not the model**:
  1. `ocr delegate preview --from <mergeBase> --to <head> --rule <base rule.json> --format json` gives the files;
  2. `ocr delegate rule ...` gives the rule groups;
  3. the task spawns one subagent per group of up to ~8 files.
  - For incremental scope, use `--from <lastReviewedSha> --to <head>`, and include only the groups that changed.
- **Lead conversation** (one per PR epoch, owned by the per-PR system conversation):
  - Purpose: whole-PR understanding across pushes. It writes the review intro, reconciles the subagents' outputs, and judges cross-file issues.
  - Each review run submits one turn: the ledger slice (open findings and statuses, authoritative), the delta, and the subagents' findings. It returns a structured verdict plus cross-file findings.
  - **Rebuild rules**: `reset(handoff)` from the ledger and the PR digest when:
    - the branch is force-pushed or rebased (`lastReviewedSha` is not an ancestor);
    - the base changes;
    - the provider switches;
    - it goes over a token budget;
    - the last turn is older than the cache window (~10 min);
    - the epoch changes.
    - Rebuilding is cheap because nothing important lives only in the transcript.
  - On supersede, the review's abort handler calls `lead.abort()`, so a partial turn stays inert.
- **Subagents get ledger slices too**, e.g. "these findings already exist on your files; don't repeat them; say if they're fixed".
- **Untrusted text**: the PR title, body, comments, issue bodies, OCR rules, and atlas excerpts go into the **user turn** as quoted data, never into system sections.
- **Tools**: read-only and realpath-contained to the worktree (symlinks escaping it are refused). Tool I/O and scanners run as a separate uid that cannot read `/data/auth`, with a scrubbed environment. The App key is a secret file, not an env var.
- **Admission controller** per provider account:
  - every generation, compaction, classifier call, and reply passes through it, with a concurrency cap per account, a 429 cooldown, and a breaker that remembers the reset time;
  - billing and auth errors are kept separate from transient ones;
  - API-key fallback happens only under a configured daily spend ceiling, and the summary says when it was used.
- `report_findings`: its arguments are validated by the tool's `parameters` schema, and invalid entries are returned to the model as errors.

### 4. Replies and feedback
- `bb.reply` gets a **small fresh conversation** (fast tier), not a fork. It is seeded with the ledger entry, the thread, the code at the current head (its own worktree), and the PR digest. It answers in the thread.
- It classifies the message as `agree`, `false_positive`, `wont_fix`, `question`, or `atlas_correction`. The classification is only a **proposal**:
  - AI finding + `false_positive` from the PR author or anyone with write access: suppressed on this PR, and the thread is resolved.
  - **Deterministic finding**: never suppressed by a reply. The bot answers "use `@bumblebee waive <fp> <reason>`". Waivers must come from a **non-author with write access**, are recorded in the ledger (approver, reason, scope = this PR), and are shown in the summary.
  - Generalizable lesson: proposed to the rolling `bumblebee/learnings` PR, which humans merge. That branch is protected by a ruleset; the App may push only to `bumblebee/*`.
  - `atlas_correction` from someone with write access: queued for the atlas task, then applied and pinned.
- A reply in a thread that has a human answer is never auto-resolved unless the reply was classified `agree`.

### 5. Publishing (idempotent via outbox + reconcile)
- Every GitHub write is first recorded as an intent in `bb.outbox`, keyed `(pr, generation, kind, fp-set)`. Then it is executed, then marked done with the ids, each step in its own commit.
- On restart, an intent in `pending`/`unknown` state is **reconciled before retry**: list the bot's reviews and comments by hidden markers (`<!-- bb:run=<reviewTaskId> -->`, `<!-- bb:fp=... -->`, `<!-- bb:summary -->`) and the Check Runs by `external_id`, and post only what's missing.
- **Review**:
  - one `createReview(event: COMMENT)` per chunk of ~50 comments, paced against secondary rate limits; there is still no cap on the total;
  - on a 422, bisect to isolate the bad anchors and move those to the summary;
  - then fetch `reviewThreads` (GraphQL, paginated) to store the thread node ids in the ledger.
- **Sticky summary**:
  - edited in place;
  - ownership is checked as author = our App **and** the marker;
  - truncated at ~60k characters, with the overflow moved to the Check Run output;
  - the summary sections are: Gate, Security, AI review, Checks, Design, Fixed since last review, Waivers, Cost.
- **Check Run**: identified by `external_id = <pr>:<generation>`, and always completed.
- **Auto-resolve**:
  - **deterministic findings only in v1**: resolved when the scanner ran `ok` and the fingerprint is gone;
  - AI findings are marked "possibly fixed" in the summary, not resolved;
  - `resolveReviewThread` permission is spiked in M0.

### 6. Close, merge, reopen
- `closed`: the reply tasks finish, the worktrees are removed, and the transcripts are kept until retention expires.
- `merged`: `bb.repoState.pendingMerges += { pr, mergeSha, digestSource }`, then `kick` `bb.atlas.merge`. That is one short task per repo at a time, which drains the pending list.
  - Its first step asks the lead, or a fresh conversation over the ledger and the PR's merged diff, for the **PR digest**.
- `reopened`: `epoch++`, and a fresh lead on the next review. The ledger is kept.

### 7. Failure paths
- **Crash anywhere**: tasks resume from their last checkpoint; the outbox reconciles GitHub writes; slots are rebuilt from live tasks on boot.
- **Scanner `tool_failed`/`infra_unavailable`**: the gate fails closed with an actionable message ("osv DB unavailable: re-run"). A breaker stops hammering a dead upstream, and the reconciler re-kicks after recovery.
- **No model available**: the AI section reads "skipped (reason)". The gate is unaffected.
- **Durability note**: SQLite WAL with `synchronous=NORMAL` survives a process crash but can lose the newest commit on a power or host failure, so take nightly `.backup` snapshots.

### Atlas: a living map of the product and its review history

The agents read a lot of code and PR context anyway. We keep what they learn so later reviews start smarter.

The atlas is stored **in Bumblebee only**: SQLite plus markdown files under `/data/atlas/<owner>/<repo>/`. It never shows up in repos.

**What it holds** (scope chosen: product + review history):

1. **Product map** (LLM-maintained markdown):
   - **features** (`features/<slug>.md`): what it does for users, its main user flows, business rules and invariants, and **which code implements it** (paths and symbols);
   - a **domain glossary** (`glossary.md`), e.g. term → meaning → where it lives in code;
   - an index (`index.md`) of features and paths.
   - Sources: PR titles and bodies, linked issues (`Fixes #12`), repo docs and READMEs, and what the agents learned while reviewing.
2. **Review history** (deterministic, derived from the `bb.ledger` docs, so no LLM cost):
   - per path or module: finding counts by category over time, false-positive rate, and hotspots (churn × findings);
   - per check and scanner: hit rate and how often its findings are dismissed. This feeds tuning.
3. **Structural index** (deterministic, no LLM, cheap, refreshed on every merge). This is the plumbing that ties features to code. It is **not** LLM-written module docs (not chosen).
   - tree-sitter symbols plus an import graph, through an aider-style repo map (`repo-mapper`, Rust, PageRank over the symbol graph) or ast-grep queries;
   - a **ck** hybrid search index (BM25 + local jina-code embeddings, no API), shared with the design check (see Indexing).

**Shipping order**: history stats first (plain derivation). Product pages ship **only after the pilot shows a context gap** they would fill. Success metric: precision/recall on the golden PR set, with versus without atlas context.

**How it is built: lazily, using the reviews' own work.**
- During a review, the lead conversation has a `note_feature` tool. It records what it learned about a feature or term (path-scoped and cheap) into a staging area for that PR.
- **Atlas pages are only updated from merged PRs.** Notes from PRs that are closed without merging are discarded, so abandoned or wrong work never pollutes the map.
- **One short `bb.atlas.merge` task per repo at a time** (no long-lived task) drains `bb.repoState.pendingMerges`. For each merge it:
  1. refreshes the structural index for the default branch;
  2. maps the merged diff → the affected feature pages (through the paths each page lists) → a fast-tier "atlas editor" subagent;
     - inputs: the PR digest, the staged notes, the current pages, and the diff;
     - it **edits those pages only**, or creates a new feature page when none matches;
     - every page records the `sourcePRs` and the `lastVerifiedSha` it is based on;
  3. recomputes the review-history stats.
- The first PR that touches an unmapped area seeds its page. Coverage grows with use, and there is no up-front bootstrap cost.
- **Staleness**: a page whose paths changed in N merges without being re-verified is marked `stale`. Reviews then treat it as a hint, not as fact.

**How reviews use it**
- `prepare` looks up the feature pages, glossary entries, and history stats for the changed paths, and adds a compact "Atlas context" prompt section (token-budgeted) to the lead and subagents:
  - "this file implements *Refunds*; invariant: a refund never exceeds the captured amount";
  - "`src/billing/` has had 4 null-handling findings in the last 30 days".
- **Blast radius**: from the import graph, list which other features depend on the changed symbols. Lets the reviewer flag "this also affects Checkout".
- Tools: `atlas_search(query)`, `atlas_page(slug)`, `who_uses(symbol)`, plus `code_search(query)` when the index exists.
- Hotspot paths are **shown** as context. They do **not** automatically get a deeper or extra review round: that would make hot paths hotter (a feedback loop). Checks with a high false-positive rate are flagged in the summary for tuning.
- **Blast radius is approximate**: the import graph misses runtime dispatch and Terraform relations, and is labelled as such.

**Corrections** (the atlas is invisible to repos, so it needs a way to be fixed)
- `@bumblebee atlas <feature>` replies with the page, so a human can inspect it.
- A reply like "that's wrong, refunds can exceed…" **from someone with write access** goes to the reply agent, which classifies it as an `atlas_correction` and queues it for the atlas task. Human corrections win over LLM-inferred content and are marked `pinned`.
- `bumblebee atlas show|export|reset <repo>` in the CLI.

### Built-in check: design review (ported from `~/.agents/skills/design-review`)

This reviews the **shape** of a change, not whether it's correct: depth, where seams sit, composition, reuse, cohesion. It runs as a **built-in check** on every PR, and repos can turn it off with `checks.design: false`.

It deliberately overrides the skill's "never part of another review fan-out" rule. We keep its spirit by giving it its own subagent and its own summary section.

**What gets ported** (into `src/checks/design/`, owned by Bumblebee from then on):
- `principles.md`, copied as-is (APoSD, WELC, Fowler, POODR, Metz, VCP tables). It's still the single file to edit to tune the standard.
- The `design-reviewer` persona, turned into a prompt section: vocabulary, the five lenses, anti-noise rules, the finding format, and "no neighbor evidence, no finding". The procedure is rewritten around Bumblebee's tools instead of `git`/`rg`/`python3 jev.py`.
- `jev-questions.json`, copied as-is (question sets, `_weights`, `_tiers`).
- `jev.py`, rewritten in TS (`src/checks/design/jev.ts`):
  - Jev calls go through **pi-ai's built-in `typesafe` classifier provider** (`models.classify(jev-latest, { state }, …)` with `TYPESAFE_API_KEY`), so no separate HTTP client is needed;
  - every answer goes to a `bb.jevLog` doc (exported as JSONL), the equivalent of `jev-log.jsonl`, so the thresholds can be retuned;
  - classifier calls use the catalog **classifier** model object (`getModelOfType("classifier","typesafe","jev-latest")`), not a chat model;
  - port the behaviour exactly: truncation, the `new_abstraction` override, dynamic `pick-best` criteria, candidate caps, and the no-key fallback. Version the port, prompts, and question sets;
  - **Data egress**: Jev receives code snippets at `api.typesafe.ai`, a third vendor besides OpenAI and Anthropic. Accepted by the user (key provided); listed in the egress inventory;
  - `triageDiff(diff)` uses the `diff-triage` set, giving the `skip | light | full` tier;
  - `extract(files)` finds exported symbols, their extents, and literals. Use tree-sitter or ast-grep instead of the Python regexes, for TS/JS/Python/Go;
  - `search(sentences)` runs an embedding search over the **default-branch index** (see Indexing below), plus `rg` on the literals, and removes self-hits and boilerplate;
  - `screen(newCode, hits)` runs `pick-best` + `pair-screen`, then applies the composite weights and tiers (drop < 0.35, strong ≥ 0.6, one `review` per symbol).
  - We drop the `jgrep` / native-jev engines, which exist only for comparisons.

**Delivery path**:
1. M7a: shell out to the existing `jev.py` (Python is in the image for checkov/ruff anyway), using the vendored `principles.md`, persona, and questions.
2. M7b: the TS port, once the thresholds stop moving. Parity is measured on a calibration set across TS/JS/Python/Go (same-file reuse, methods, Go receivers), and disagreements are reported, not hidden.

**Flow inside a review** (a `bb.check.design` child task during fanout):
1. `triageDiff`. On `skip`, the summary says "Design: skipped by triage (structure 0.2)" (a triage verdict, not proof) and nothing else runs.
2. A `light` tier runs the reuse lens only. A `full` tier runs everything.
3. A deep-tier subagent with the design persona and principles gets:
   - read-only tools: read, grep, ast-grep, `who_uses`;
   - the **design tools** `design_extract`, `design_search`, `design_screen` (the TS port), which it uses for the reuse sweep: write one sentence per behaviour → search → screen → read the strong hits;
   - atlas context *when available*. The check must work without the atlas.
4. Output is at most **7 findings**, each with lens, file:line, evidence, why it hurts, principle, deeper shape, and cost. This goes in a dedicated **"Design" section of the sticky summary**, never inline, and design findings never block.
   - When the sweep is degraded (no index yet, Jev down), the summary says so and never gives a bare "clean".
5. Design findings are fingerprinted like the others. A re-review doesn't repeat them, and "false positive" replies feed learnings.

Not ported: plan mode (there's no plan in a PR) and scouts. Large PRs are handled by Bumblebee's own fanout: split the new files into groups and give each a design subagent, plus one judge that merges and re-ranks their output to 7.

### Indexing: one per-repo similarity index (decided after the M0 spike: OpenAI embeddings, no ck)

**Why it exists.** The design check's reuse sweep ("is this already in the codebase? where else do we do this?") needs **semantic** recall. The user saw in practice that grep or the LLM alone miss these matches, and that scanning every chunk through Jev is too expensive. Embeddings give a cheap shortlist (~top 15 per behaviour sentence). Jev and the judge then screen only that shortlist, as in `jev.py`.

**Why not ck.** M0 step 4 measured jina-code on CPU at ~3 files/min (~9 h for a 1.7k-file monorepo; ~2 h on an M5 Pro). ck 0.8.1 is CPU-only and can't use external vectors.

**Design** (`src/index/`, ~200–300 lines):
- **Chunking**: ast-grep/tree-sitter symbol extents (functions, classes, methods, exported consts), with fixed-size windows as a fallback. Imports, docstring banners, and boilerplate are dropped (as in `jev.py`).
- **Embeddings**: OpenAI `text-embedding-3-large` with `dimensions: 1024` by default (OpenAI's best embedding model as of Nov 2026; `-3-small` is configurable). Full builds use the Batch API (half price, ~$0.65 for the largest repo); per-merge refreshes use the standard API, through the existing `openai` API key. Batched requests, with **every vector cached by `sha256(model + chunk text)`**, so unchanged code is never re-embedded across merges, re-indexes, or renames.
- **Storage**: one file per repo snapshot, `/data/index/<owner>/<repo>/<sha>.vec`: a JSON manifest (path → chunks with ranges and hashes) plus a Float32 matrix, with the `current` pointer swapped atomically. A shared content-addressed vector cache sits at `/data/index/cache/`.
- **Search**: brute-force cosine top-k in memory (a 1.7k-file repo is ~20–40k chunks × 1,024 dims, ~80–160 MB as float32, a few ms per query). It's hybrid with `rg` on literals; exact self-hit ranges are removed; every hit is labelled with its source SHA and re-read at the reviewed base/head before it's cited.
- **Builds**: a short `bb.index.refresh` task on default-branch `push`, which re-chunks only changed files and embeds only uncached chunks. The first build per repo takes minutes and costs well under **$1.50** (8–10M tokens for the largest repo).
- **Calibration (M7)**: compare `-3-small`, `-3-large`, and optionally `voyage-code-4` / Codestral Embed on known duplicates from our repos; switch only if OpenAI misses real matches.
- **Swappable**: the embedder is one interface (`embed(texts) → Float32Array[]`), so a local engine (Ollama / llama-server) can be added later. Changing the model means a re-index.

**Egress**: code chunks go to OpenAI, which already receives code for Codex reviews. No new vendor.

**Consumers**: `design_search` (reuse sweep), `atlas_search` / `code_search` (reviewers and the atlas editor). `who_uses` / blast radius stay structural (ast-grep / import graph).

## Approach

### Runtime shape
One Node 22 process (Hono server, plus the pi-durable Harness, plus the GitHub client) in Docker, with a `/data` volume:

- `bumblebee.sqlite` holds Harness storage **only**. All Bumblebee state is pi-durable docs, so there is no second connection;
- `mirrors/` holds bare repo caches;
- `worktrees/` holds per-review checkouts;
- `auth/` holds credentials.

Caddy or a Cloudflare Tunnel sits in front for the public webhook URL.

### Durable model
See **End-to-end flow → Durable building blocks**. In short: per-PR `bb.prState` + `bb.ledger` docs, Session-level `bb.inbox` / `bb.slots` docs, a per-review `bb.outbox`, and short tasks (`bb.review`, `bb.reply`, `bb.scan`, `bb.check.*`, `bb.atlas.merge`, `bb.index.refresh`, `bb.reconcile`). No task waits on signals for external events. Every webhook commit updates docs and starts or aborts tasks directly.

### AI subagents
- Tools are **read-only**: `read`, plus custom `grep`, `git_show`, `git_diff`, `list_files`, **realpath-contained** to the worktree and run as a uid that can't read `/data/auth`. There is no general `bash` and no write tool. All PR-sourced text is untrusted and goes in the user turn (§3).
- Each subagent also gets a `report_findings` tool whose `parameters` schema is: `{ path, startLine, endLine, severity: critical|high|medium|low, category, title, body, suggestion? }`. It sets `control.terminate` once it has reported.
- System prompt sections (trusted, from base): the general doctrine, the OCR rule group, and the repo's `.bumblebee/review.md` and `learnings.md`. The PR title, body, and comments go in the user turn.
- **Model tiers** live in config: `deep` (codex gpt-x / claude-code opus) for the general review, and `fast` for focused checks and replies. Each tier has an ordered fallback chain across providers. We switch on rate-limit or billing errors (`runFailure`, or a `Claude Code billing` error).
- Concurrency: `BB_MAX_REVIEWS` review slots (default 4) **plus** a per-provider-account admission controller that covers every model call (§3). Fan-out materialization is bounded too: at most N subagents live per review.
- The prompt also includes `.bumblebee/learnings.md` (from the base branch).

### Focused checks: `.bumblebee/checks/*.md`, read from the base branch

```md
---
name: no-raw-sql-in-handlers
paths: ["src/api/**/*.ts"]
severity: high          # severity of findings it reports
model: fast             # fast | deep
blocking: false         # AI checks can't block in v1 (policy); ast-grep checks may
rule: ./rules/no-raw-sql.yml   # optional: deterministic ast-grep rule instead of / before LLM
---
Flag any handler that builds SQL by string concatenation or template literals...
```

- A check runs only when changed files match `paths`.
- Its subagent sees only those files' diffs plus read tools.
- If `rule:` is set, we run ast-grep first. The LLM then either explains each hit or is skipped when `llm: false`.

### Per-repo config: `.bumblebee/config.yml`, all optional
`enabled`, `exclude`, `scanners: { osv: true, fallow: false, ... }`, `minSeverity` (default medium, AI only), `models: { review: deep }`, `background` (passed to OCR as `-B`).

### Credentials
- `TYPESAFE_API_KEY` (env) is for the Jev classifier used by the design check. Without it, the check degrades to a full review with no screening, and the summary says so.
- `bumblebee login openai-codex` is a CLI command that runs `models.login(...)` (device/OAuth flow) into a file-backed `CredentialStore` at `/data/auth/pi-auth.json`. This is our own small implementation of pi-ai's `CredentialStore` interface.
- For Claude: `docker compose exec bumblebee claude auth login`, with `CLAUDE_CONFIG_DIR=/data/auth/claude`.
- GitHub App private key and webhook secret come from env or Docker secrets.

### GitHub App
- Permissions: Contents **RW** (needed only to push the `bumblebee/learnings` branch), Pull requests RW, Checks RW, Issues RW (PR comments), Metadata R.
- Events: `pull_request` (`closed` + `merged` → atlas), `issue_comment`, `pull_request_review_comment`, `check_run.rerequested` (our App's checks only), and `push` to the default branch (the only index-refresh trigger).
- Issues R lets the atlas read linked issues; it is already covered by Issues RW.
- Libraries: `@octokit/app` + `@octokit/webhooks`, using `verify` on the raw body in Hono.
- Respond 202 immediately. `X-GitHub-Delivery` is de-duplicated in the `bb.inbox` doc **in the same commit** as routing (§1).
- Also subscribe to: `pull_request.edited` (base change), `merge_group` (if merge queues are used), and `installation`/`installation_repositories` (enrolment changes, renames).
- A repository ruleset restricts the App's pushes to `bumblebee/*` branches. Branch protection requires the "Bumblebee" check **from this App** only after M3 has run with metrics.

## Files to create

```text
package.json, pnpm-workspace.yaml (single package for v1), tsconfig.json, biome.json
Dockerfile                       # node:22 + git + pinned scanner binaries + ocr + claude CLI
docker-compose.yml               # bumblebee + caddy/cloudflared, /data volume
.env.example
src/main.ts                      # boot: config → models → registry → Harness.open → Hono → resume()
src/config/env.ts                # zod-validated env
src/config/repo-config.ts        # .bumblebee/config.yml + checks loader (frontmatter via `yaml`)
src/github/app.ts                # @octokit/app, installation clients
src/github/webhooks.ts           # Hono route, verify, normalize → router
src/github/publish.ts            # review + sticky summary + check run, diff-line mapping
src/github/diff.ts               # unified diff parse → anchor map (LEFT+RIGHT, renames, multi-line validation)
src/git/workspace.ts             # bare mirror cache, worktree add/remove, merge-base
src/models/index.ts              # createModels + codex + claude-code + api-key providers, tiers/fallback
src/models/credential-store.ts   # file-backed CredentialStore
src/durable/harness.ts           # Harness.open(sqlite), env factory, onReport → logger, telemetry
src/durable/docs.ts              # bb.prState, bb.ledger, bb.inbox, bb.slots, bb.outbox, bb.repoState, bb.jevLog
src/durable/router.ts            # pure reduce(prState, event) + kick(): start/abort tasks in the webhook commit
src/durable/slots.ts             # review slots, waiting list, fairness, release-on-terminal, rebuild-on-boot
src/durable/tasks/review.ts      # bb.review: debounce → prepare → scan/ai → gate → aggregate → publish → finish
src/durable/tasks/scan.ts        # bb.scan (generic runner + completion record)
src/durable/tasks/reply.ts       # bb.reply (fresh conversation seeded from ledger; classify → proposal)
src/durable/tasks/reconcile.ts   # bb.reconcile: periodic open-PR sweep, stuck checks, orphan slots
src/durable/tasks/atlas-merge.ts # bb.atlas.merge: drain pendingMerges → digest → atlas editor
src/durable/tasks/index-refresh.ts # bb.index.refresh: SHA snapshot build + atomic swap
src/models/admission.ts          # per-provider-account admission controller, cooldown, breaker, spend ceiling
src/github/outbox.ts             # publication intents, reconcile-by-marker, chunked createReview, 422 bisect
src/github/threads.ts            # reviewThreads (GraphQL), resolveReviewThread
src/admin/socket.ts              # unix admin socket for the CLI (login/status/dry-run)
src/scanners/policy.ts           # per-scanner scope + blocking policy manifest (versioned)
src/agents/lead.ts               # per-PR lead (projection): turns, reset(handoff) from ledger, abort on supersede
src/github/learnings.ts          # rolling bumblebee/learnings branch + PR
src/atlas/store.ts               # /data/atlas files + atlas page docs (paths, sourcePRs, lastVerifiedSha, stale, pinned)
src/atlas/structure.ts           # repo-mapper / ast-grep symbol + import graph, who_uses, blast radius
src/index/chunk.ts               # ast-grep symbol chunking + boilerplate filter
src/index/embed.ts               # Embedder interface; OpenAI text-embedding-3 impl; content-hash vector cache
src/index/store.ts               # per-SHA snapshot (manifest + Float32 matrix), atomic current pointer, cosine top-k
src/checks/design/principles.md  # ported verbatim
src/checks/design/persona.md     # design-reviewer persona adapted to Bumblebee tools
src/checks/design/jev-questions.json  # ported verbatim
src/checks/design/jev.py         # M7a: vendored jev.py, shelled out
src/checks/design/jev.ts         # M7b: TS port (triageDiff/extract/search/screen via pi-ai typesafe classifier)
src/checks/design/tools.ts       # design_extract, design_search, design_screen
src/checks/design/task.ts        # bb.check.design: triage → subagent → ≤7 findings → Design section
src/atlas/editor.ts              # atlas-editor subagent (merged diff + digest + notes → page edits)
src/atlas/history.ts             # hotspot + false-positive stats derived from bb.ledger docs
src/atlas/context.ts             # token-budgeted "Atlas context" section for reviews
src/agents/atlas-tools.ts        # note_feature, atlas_search, atlas_page, who_uses, code_search
src/github/permissions.ts        # write-access checks for commands, replies, waivers, atlas edits
src/agents/subagent.ts           # create owned conversation, configure model/tools, submit, collect
src/agents/tools.ts              # read-only realpath-contained tools + report_findings (parameters schema)
src/agents/prompts/*.md          # general doctrine, check wrapper, reply
src/review/ocr.ts                # ocr delegate preview/rule (json) wrapper
src/review/checks.ts             # focused-check runner (ast-grep and/or LLM)
src/review/aggregate.ts          # normalize, filter-to-diff, dedupe, rank, cap, gate decision
src/review/finding.ts            # Finding type + fingerprint
src/scanners/registry.ts         # applicability by changed paths
src/scanners/{osv,betterleaks,opengrep,fallow,ruff,govulncheck,checkov,hadolint,zizmor,actionlint}.ts
src/scanners/sarif.ts            # SARIF → Finding
src/cli.ts                       # `bumblebee login|status|review <repo#pr> --dry-run`
docs/setup.md, docs/checks.md    # GitHub App creation, logins, writing checks
examples/.bumblebee/             # sample config.yml, review.md, checks/*.md
```

## Reuse (don't rebuild)
- **pi-durable**: `Harness`, `defineTask`, `defineDoc`, `defineTool`, `defineExtension`, `createRegistry`, `harness.abortTask`, `sleepUntil`, `openNodeSqliteStorage`, `NodeExecutionEnv`, conversation `reset(handoff)`, `telemetry` + `onReport`, the subagent pattern from README §"Abort and Subagents" (`test/examples/21-subagent-foreground.ts`), and child tasks from `23-child-tasks.ts`. Signals are used only internally (e.g. `SubmissionSettled`), never as an external event queue.
- **pi-ai**: `createModels`, `openaiCodexProvider`, `openaiCodexOAuth`, `anthropicProvider` / `openaiProvider` for API-key fallback, the `CredentialStore` interface.
- **pi-claude-code**: `createClaudeCodeProvider()` from `src/provider.ts`, which is a pi-ai provider and needs no pi-coding-agent at runtime (only types in `index.ts`).
- **OCR**: `ocr delegate preview|rule --format json`; its system rulesets and `.opencodereview/rule.json`.
- **Scanners**: SARIF output wherever available, so one parser (`sarif.ts`) covers most of them.
- **Octokit**: `@octokit/app` installation auth, and `pulls.createReview` with `comments[]` (line/side/start_line).

## Steps (milestones; each one ships and is piloted before the next)

**M0: spikes (days)**
- [x] pi-durable toy: the `bb.prState` doc + short tasks, abort-on-supersede, kill -9 and restart, slot rebuild, outbox reconcile.
- [x] Auth: Codex OAuth via a file `CredentialStore` (atomic writes + file lock); pi-claude-code from a pinned git commit. Measure **tokens, quota, and `claude` spawns for one real review** on each.
- [x] GitHub: `resolveReviewThread` with an App installation token; chunked `createReview` + 422 behaviour; multi-line/LEFT anchors.
- [x] ck index build/refresh time and disk on the 3 largest repos.

**M1: deterministic bot** (pilot on 2 repos; check *not* required)
- [ ] Scaffold (pnpm, TS, biome, zod env, pino), Docker image with pinned scanners (SHA-verified), docker-compose + tunnel, admin socket + CLI.
- [ ] Webhooks → `bb.inbox` + router + `bb.prState` + slots + reconciler.
- [ ] Mirror/worktree, anchor map, base-sourced config.
- [ ] betterleaks + osv (base vs head, offline DB) + curated opengrep (pinned rule commit), with the policy manifest and completion records.
- [ ] Gate (new-vs-merge-base, fail-closed + breaker), the waiver command, the outbox publisher, the sticky summary, a Check Run that always completes, bot/draft handling.

**M2: stateless AI review**
- [ ] Model tiers + the admission controller; OCR delegate with explicit refs and base `--rule`; deterministic fan-out of subagents; `report_findings`; `bb.ledger`; minSeverity; `--dry-run --show-prompt`.
- [ ] **Golden PR set** (20–40 historical PRs with known issues) + metrics (precision per rule/model, tokens, $, latency).

**M3: incremental**
- [ ] Debounce, supersede, delta scope from the ledger; auto-resolve of **deterministic** findings; "possibly fixed" notes for AI findings.
- [ ] After metrics look good: make the check required in branch protection.

**M4: per-repo checks + more scanners**
- [ ] `.bumblebee/checks/*.md` (rule files read from base); fallow, ruff S/B, zizmor + actionlint, hadolint as **advisory**; govulncheck and checkov as advisory until their adapters are validated.

**M5: replies + learnings**
- [ ] `bb.reply` (fresh conversation seeded from the ledger), proposal-based classification, per-PR suppression for AI findings, the rolling learnings PR.

**M6: lead conversation**
- [ ] The lead as a projection (reset rules, abort on supersede); **A/B against M3** on the golden set and live pushes; keep it only if recall or cost improve.

**M7: design check + index**
- [ ] M7a: per-repo embedding snapshots (OpenAI, content-hash cache) via `bb.index.refresh`; design check shelling out to the vendored `jev.py`; Design summary section.
- [ ] M7b: TS port with a calibration set.

**M8: atlas**
- [ ] History stats (derived) first. Structural index + approximate blast radius. Product pages + editor only if the golden-set A/B shows a context gap.

## Verification
- **Local, no GitHub**: `bumblebee review owner/repo#123 --dry-run` clones, runs the full pipeline, and prints the findings JSON plus the rendered review markdown instead of posting.
- **Crash tests**: `kill -9` (a) between receiving the webhook and the commit, which GitHub redelivers and the event gets routed once; (b) during fanout, where the review resumes; (c) right after `createReview` returns, but before the outbox is marked done. The outbox reconciles by marker, and no duplicate review appears.
- **Gate correctness**: a PR keeping an existing critical CVE across two pushes still fails on push 2; a PR touching a file with *pre-existing* opengrep debt passes; a no-model outage doesn't change the gate; a superseded run's check ends `cancelled`.
- **Authz**: the PR author replying "false positive" on a secret finding does **not** clear the gate; `@bumblebee waive` from the author is refused; a non-author maintainer can waive it, and the waiver shows in the summary.
- **Trust boundary**: a PR that edits `.gitleaks.toml`/`rule.json`/`.semgrepignore` or adds `gitleaks:allow` doesn't change its own results.
- **Symlink**: a PR adding `link -> /data/auth/pi-auth.json` can't be read by the tools.
- **Webhooks**: use `smee.io` or a cloudflared tunnel to a test org with a sandbox repo, plus seeded PRs:
  - a lockfile adding a vulnerable package: osv fails the check;
  - a fake AWS key: betterleaks fails;
  - SQL concatenation: opengrep plus the focused check comment inline;
  - a workflow using `pull_request_target` with an injection: zizmor flags it;
  - a TS file with an unused export: fallow posts an advisory.
- **Incremental**: push a second commit and confirm only new findings are posted and the summary is edited in place. Push during a running review and confirm the old review is superseded.
- **Commands and replies**:
  - `@bumblebee review` re-runs the review, but only for users with write access.
  - Replying to a bot comment gets an answer in the thread.
  - A "false positive, we do X on purpose" reply suppresses the finding and adds a commit to the `bumblebee/learnings` PR. After that PR merges, a new PR doesn't get the finding again.
- **Auto-resolve**: fix a flagged secret/CVE in a follow-up push and confirm the thread gets "✅ Fixed" and is resolved. A fixed AI finding is only marked "possibly fixed".
- **Races**: 3 pushes within 30 s produce one review, of the last SHA. Closing the PR mid-review cancels it cleanly.
- **Queue**: open 6 PRs at once. Exactly 4 run at a time, and a `@bumblebee review` jumps the queue.
- **Fail-closed**: break the betterleaks binary and confirm the Check Run fails with "scanner did not complete".
- **Filters**: a draft gets a neutral check; a dependabot lockfile PR runs osv and can fail, with no AI.
- **Design check**:
  - a bug-fix-only PR gives "no design surface";
  - a PR adding a helper that duplicates an existing util on `main` gives a Reuse finding citing the existing file:line, a principle, and a Fowler refactoring;
  - with the index deleted, the summary says the sweep was degraded and gives no bare "clean";
  - compare 3–4 PRs against the local `/design-review` skill on the same diffs and confirm the port reaches similar verdicts.
- **Atlas**:
  - merge a PR that adds a feature, and a feature page appears that lists its paths and that PR;
  - a later PR touching those paths shows "Atlas context" in its prompt (check it with `--dry-run --show-prompt`), and its summary mentions the blast radius;
  - a PR closed without merging leaves the atlas unchanged;
  - correcting a page with an `@bumblebee` reply makes the next review use the corrected text.
- **Fallback**: revoke or limit codex and confirm the claude-code provider takes over. Trigger the overage guard and confirm a clean failure plus a summary note (the guard fires *after* the first charged turn, so it isn't a zero-overage guarantee).
- **Quality (golden set)**: precision and recall per milestone, tokens/$/latency per PR, and the incremental-vs-full disagreement rate.
- `pnpm typecheck && pnpm lint && pnpm build`; `docker compose up` on the VM; `/healthz`.

## Risks / notes
- **Subscription ToS** (user-accepted): both reviewers flagged that one person's ChatGPT/Claude login powering a team bot conflicts with individual terms and seat-scoped quotas, and that OpenAI's and Anthropic's docs point automation at API keys. Mitigations: dedicated bot seats, the admission controller, the API-key fallback, and a kill switch (`BB_PAUSED`).
- **Data egress inventory**: OpenAI (Codex), Anthropic (Claude), and TypeSafe (Jev) all receive code snippets.
- **Licences**: betterleaks/gitleaks/fallow/zizmor/actionlint/ast-grep/ruff are MIT; osv-scanner/checkov/ck are Apache-2.0; govulncheck is BSD-3; opengrep is LGPL-2.1; hadolint is GPL-3.0 (fine as an unmodified subprocess in an internal image). The **rules** carry their own licences: Semgrep Rules License v1.0 allows internal use only; opengrep-rules is LGPL + Commons Clause. Pin rule commits and keep notices. Re-check before ever distributing the image.
- **Missing pieces now owned by milestones**:
  - observability: wire the pi-durable `telemetry` option; trace delivery → PR epoch → task → model/scanner → GitHub write; alert on `onReport`, stuck checks, auth refresh failures, and index SHA lag;
  - cost: tokens per review (including cache-read and compaction), a daily budget, and `BB_PAUSED`;
  - backups: SQLite `.backup` nightly plus `/data/auth` and `/data/atlas`, with a restore rehearsal;
  - retention: prune closed-PR transcripts and worktrees;
  - upgrades: task/doc version migrations, a staging replay before bumping pi-durable, and a pinned `claude` CLI with auto-update off;
  - secret redaction: secret values never go into comments, logs, or prompts.
- pi-durable and pi-claude-code are both experimental. Pin exact versions and commit the lockfile.
- Anthropic may change how `claude -p` is billed. Codex is primary for that reason, and the API-key fallback exists. pi-claude-code also routes requests through a local relay and respawns `claude` at tool boundaries; M0 measures this.
- We use plain worktrees on the host (your call; the repos are internal). The agent's tools are still read-only, and scanners run without network where possible. osv and govulncheck need network to fetch their vulnerability DBs.
- Checks and config load from the **base** branch, so a PR can't weaken its own review.
- **The atlas can be wrong, and confidently so.** Mitigations:
  - it is updated only from merged code;
  - it records sources and a SHA per page, and goes stale over time;
  - human corrections are pinned;
  - prompts present atlas context as "background that may be outdated; verify against code".
- Atlas files contain code-derived knowledge, so treat `/data` as being as sensitive as the repos (back it up, restrict access).
