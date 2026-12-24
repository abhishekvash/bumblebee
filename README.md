# Bumblebee

A self-hosted, single-VM GitHub App for automated pull request review, fail-closed security gating, and an optional cross-repo living product map (**Atlas**).

Bumblebee combines deterministic security scanners with a multi-stage AI review funnel on durable SQLite-backed execution (`pi-durable`).

---

## Features

- **Multi-stage AI review funnel** — Parallel reviewers driven by declarative `harnesses.yml` (`precision` on Antigravity `agy` / Gemini 4 Neon, independent `hunt` on `pi-claude-code` / Opus 5.6, holistic whole-PR design & architecture review backed by a host import-graph dossier and Gemini embeddings + Decisions, per-repo focused checks) feed an evidence-backed verifier and consolidator. Incremental pushes review only changed deltas and automatically recheck open findings.
- **Fail-closed security gate** — Blocks merges on new secrets (`betterleaks`), new high/critical or malicious dependency vulnerabilities (`osv-scanner` offline DB), curated high-precision security rules (`opengrep`), and repo-defined blocking `ast-grep` rules. Advisory workflow security (`zizmor`) and opt-in `actionlint` run alongside.
- **PR overview & Merge Confidence (1–5)** — Maintains a bounded overview block inside the PR description (optional Mermaid diagram, `CODEOWNERS` and high-risk path callouts) and a deterministic 1–5 Merge Confidence score, with opt-in auto-approval at 5/5.
- **Interactive PR workflow** — Responds to `@bumblebee` commands and replies in review threads, supports false-positive suppression, non-author waivers, and proposes accepted lessons via a rolling `bumblebee/learnings` PR.
- **Privilege-separated & crash-resilient** — Everything that touches PR content runs as an unprivileged `bbtool` user isolated from secrets and state; every review phase checkpoints to SQLite via `pi-durable`.
- **Atlas (optional, off by default)** — Cross-repo living product map (`features/*.md` + `glossary.yml`) updated on default-branch merges and served to coding agents over a Streamable HTTP MCP server (`:8008/mcp`).

---

## Review your own code locally

Ask your coding agent:

> Clone https://github.com/abhishekvash/bumblebee and set it up for me

It follows [AGENTS.md](AGENTS.md): it installs everything, asks which models you want, and hands you the sign-ins. To do it yourself instead, you need macOS or Linux, Node.js 24+, [pnpm](https://pnpm.io/installation), [ripgrep](https://github.com/BurntSushi/ripgrep) and at least one of these subscriptions: Claude, ChatGPT or Antigravity. Two or more give a better review, because different models check each other.

```sh
git clone https://github.com/abhishekvash/bumblebee.git && cd bumblebee && ./setup
```

Setup asks which subscriptions you have, signs you in, lets you pick a model for each stage of the review (or accept the recommended ones), downloads the security scanners and teaches Claude Code and Codex how to use Bumblebee. Then, in any repository, tell your agent:

> run bumblebee review

Or run `bumblebee` yourself for the interactive view. `bumblebee update` gets the latest version, and `bumblebee setup` changes your choices or repairs something. No GitHub App or server is involved, but your diff and the code around it go to the model providers you choose.

Your settings live in `~/.config/bumblebee`, outside the checkout:

| File | What it holds |
|---|---|
| `harnesses.yml` | `use:` lists your subscriptions, preferred first. Roles that [`harnesses.yml`](harnesses.yml) gives to any other one move to the first, and the two reviewers get different ones when they can. `roles:` holds the stages you picked a model for; the others follow the recommended models as they improve. |
| `env` | Optional `KEY=value` settings. Setup saves `GEMINI_API_KEY` here if you give it one ([create a key](https://aistudio.google.com/apikey)): it lets the design review search the codebase for similar code. A key in your shell environment wins over this file. |

---

## How a Review Works

```mermaid
flowchart TD
    Trigger["Webhook / 15-min reconciler"] --> Prep["Debounce & Prepare<br/>• Fetch PR into local git mirror + isolated worktree<br/>• Load trusted base/default-branch config (.bumblebee/, CODEOWNERS, scanner configs)<br/>• Split diff into Review Plan (≤100k chars/unit; skips generated/lock files; >8 units gated unless forced)"]

    Prep --> S1

    subgraph S1["Stage 1 — Parallel Analysis"]
        direction LR
        Scan["Security & Workflow Scanners<br/>betterleaks · osv-scanner · opengrep<br/>(+ advisory zizmor / opt-in actionlint)"]
        Precision["Precision Review<br/>agy · Gemini 4 Neon (high)<br/>1 conversation/unit"]
        Hunt["Independent Hunter<br/>pi-claude-code · Opus 5.6 (high)<br/>1 conversation/unit"]
        Design["Codebase Design Review<br/>agy · Gemini 4 Neon (high)<br/>+ Gemini Embedding 2 & Decisions"]
        Checks["Per-Repo Focused Checks<br/>LLM · ast-grep + LLM ·<br/>deterministic ast-grep"]
    end

    Precision --> Verify
    Hunt --> Verify
    Design --> Verify
    Checks -->|"advisory"| Verify
    Scan -->|"advisory"| Verify

    Verify["Stage 2 — Verification (Opus 5.6)<br/>• Refutes findings only by quoting code actually read<br/>• Scores severity as reach × impact"]
    Verify --> Consolidate["Stage 3 — Consolidation (Opus 5.6)<br/>• Deduplicates, ranks, and assigns inline vs summary<br/>• Cannot delete confirmed findings"]

    Scan -->|"blocking (bypasses Stages 2 & 3)"| Gate
    Checks -->|"blocking ast-grep"| Gate
    Consolidate --> Gate

    Gate["Gate, Ledger & Idempotent Publish<br/>• Compute pass/fail gate + deterministic 1–5 Merge Confidence<br/>• Publish Check Run, inline comments, sticky summary, and bounded PR description block"]
```

---

## Security & Trust Model

- **Base-branch policy** — `.bumblebee/`, `CODEOWNERS`, and scanner configs are always read from the target branch tip (or default branch for stacked PRs), never the PR head.
- **Isolated tool user (`bbtool`)** — Scanners, `ast-grep`, and `rg` run as uid `10002` via the setuid helper `/usr/local/bin/bb-runas`. Startup fails closed if `bbtool` can read secrets, auth tokens, SQLite, or the GitHub App key. `agy` runs with strict worktree-scoped read-only settings and an allow-listed environment (no secrets or `GEMINI_API_KEY`).
- **Auto-approval is opt-in** — `confidence.autoApprove` (base-branch config) approves only 5/5, fully-covered, same-repo PRs by writers with no unmet human-review triggers, and withdraws the approval when a later review falls short. The score is AI output over author-controlled content, so keep humans as required reviewers on sensitive repos.
- **No bypasses on secrets** — `exclude` globs skip AI review and other scanners for vendored/generated code, but `betterleaks` always scans the full commit range.
- **Network separation** — Public ingress exposes only `POST /webhooks` on port `3000`. `/healthz`, Unix admin sockets, and Atlas MCP (`:8008`, intended for Tailscale Serve or Cloudflare Access) stay off public ingress.

---

## Quick Start (Docker / Podman)

Requires a Linux VM (or Podman on macOS for dev) with **≥4 vCPU / ≥8 GB RAM**. See [`docs/github-app.md`](docs/github-app.md) and [`docs/setup.md`](docs/setup.md) for full instructions.

1. **Create the GitHub App** ([`docs/github-app.md`](docs/github-app.md)) and place credentials in `./secrets/` (never commit):
   ```sh
   mkdir -p secrets
   # Place github-app.private-key.pem and github-webhook-secret.txt in ./secrets/
   sudo chown 10001 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   sudo chmod 0400 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   ```

2. **Configure environment** (keep `BB_PAUSED=1` for first boot until logins and OSV DB are ready):
   ```sh
   cp .env.example .env
   # Set GITHUB_APP_ID, BB_BOT_LOGIN, BB_PAUSED=1, and ingress (CLOUDFLARE_TUNNEL_TOKEN or BB_DOMAIN)
   ```

3. **Build and start**:
   ```sh
   docker compose --profile cloudflared up -d --build   # or: --profile caddy
   ```

4. **Log in to subscription harnesses, warm up the offline OSV DB, and verify health**:
   ```sh
   docker compose exec bumblebee claude auth login
   # For local runs using default harnesses.yml (which routes roles to agy), also sign in to Antigravity CLI (`agy`).
   # Docker defaults to deploy/harnesses.container.yml (pi-claude-code only) unless you install/mount `agy` and override BB_HARNESS_CONFIG.
   # Set GEMINI_API_KEY in .env (or .env.local for local CLI) for Design Review embeddings & decisions.
   docker compose exec bumblebee node src/cli.ts refresh-osv
   docker compose exec bumblebee node src/cli.ts status
   ```

5. **Unpause** by setting `BB_PAUSED=0` in `.env` and running `docker compose --profile <profile> up -d`.
   > Start with 1–2 pilot repositories with few open PRs—once unpaused, the 15-minute reconciler queues full reviews for unseen open non-draft PRs.

---

## Per-Repo Configuration (`.bumblebee/`)

All files live on the repository's default/base branch and are optional:

| Path | Purpose |
|---|---|
| `.bumblebee/config.yml` | Toggle review behavior, severity floor, `exclude` globs, advisory scanners, PR description & confidence display, Atlas opt-out. |
| `.bumblebee/review.md` | Free-form repo-specific review guidelines injected into reviewer prompts. |
| `.bumblebee/learnings.md` | Team learnings maintained via the rolling `bumblebee/learnings` PR. |
| `.bumblebee/checks/*.md` | Custom focused checks (LLM-only, `ast-grep` + LLM, or blocking deterministic `ast-grep`). See [`docs/checks.md`](docs/checks.md). |

Example `.bumblebee/config.yml`:

```yaml
enabled: true
ai: true
minSeverity: medium            # critical | high | medium | low (below this goes to summary)
maxInline: 15                  # optional cap on inline AI comments
exclude: ["vendor/**", "**/generated/**"]
checks: { design: true }
scanners: { zizmor: true, actionlint: false }  # security scanners cannot be disabled
background: "Payments service; money is integer cents."
atlas: true                    # set false to opt out when BB_ATLAS_ENABLED=1
description:
  enabled: true
  diagram: true
  humanReview: true
  respectCodeowners: true
confidence:
  show: true
```

---

## Commands

### PR Comments

| Command | Access | Effect |
|---|---|---|
| `@bumblebee review` | Write | Triggers a full re-review of the current PR head. |
| `@bumblebee review --force` | Write | Forces a full AI review above the size ceiling (`BB_MAX_UNITS`, default 8) for this commit. Adding the `bumblebee:force-review` label (by a writer) forces every push while present. |
| `@bumblebee waive <fp> <reason>` | Write (non-author) | Waives a blocking finding by fingerprint; recorded in the ledger and summary. |
| `@bumblebee atlas [query]` | Read | Lists Atlas features for the repo or shows a single-repo feature slice (when `BB_ATLAS_ENABLED=1`). |
| Reply in a Bumblebee thread | Any | Answers follow-up questions; marking an AI finding as a false positive suppresses it for the PR. |

### Operator CLI & Interactive TUI (`bumblebee` / `node src/cli.ts`)

`./setup` installs the global `bumblebee` command (`~/.local/bin/bumblebee`). It runs this checkout with the Node that installed it, so it also works in repositories that pin an older one.

| Command | Purpose |
|---|---|
| `bumblebee` (in TTY) / `bumblebee tui [--repo <dir>]` | Opens the interactive TUI cockpit (launch/resume reviews on committed or uncommitted work, pick the base to review against with `b`, watch the live 3-step funnel, keep/drop findings with code context & notes, and export an agent-ready Markdown fix-spec). |
| `review [--base <ref>] [--head <ref>] [--working-tree\|--only-uncommitted\|--committed] [--no-ai] [--no-design] [--no-untracked] [--no-history] [--force] [--wait] [--agent] [--format text\|md\|json] [--out <file>]` | Reviews a local branch or working tree with the full pipeline (scanners, AI funnel, gate, Merge Confidence). Pass `--agent` for the headless closed-loop agent contract (see [`docs/agent-loop.md`](docs/agent-loop.md)). |
| `index [path] [--ref <ref>]` | Pre-warms the incremental Gemini Embedding 2 codebase snapshot for Design Review. |
| `setup` | Sets up or repairs local reviews: subscriptions, a model per stage, scanners, OSV database, Gemini key, agent skill. `--yes` asks nothing and keeps earlier choices; `--list`, `--use` and `--stage` are for agents ([AGENTS.md](AGENTS.md)). |
| `update` | Pulls the latest version, then reinstalls dependencies, the vendored build and scanners as needed. |
| `status` | Prints harness readiness (`harnesses.yml`), role routing, `GEMINI_API_KEY` status, OSV DB readiness, Sentry state, and active tasks (works locally without a server too). |
| `login openai-codex` | Signs in to the ChatGPT/Codex subscription used by `pi-codex` roles. |
| `refresh-osv` | Refreshes the `/data/osv-db` offline vulnerability database (~260 MB). With no server running, refreshes the local one. |
| `reconcile` | Runs an immediate catch-up sync across installed repositories. |
| `atlas <subcommand>` | Manage Atlas bundles & journal (`validate`, `push`, `pull`, `list`, `show`, `refresh`, `log`, `revert`). See [`docs/atlas.md`](docs/atlas.md). |

---

## Harnesses, Models & Size Limits

All LLM review stages run strictly on subscription harnesses configured declaratively in [`harnesses.yml`](harnesses.yml) (overridable via `BB_HARNESS_CONFIG`). Zero paid LLM API keys are used — the only API key is `GEMINI_API_KEY` for Design Review's embeddings (`gemini-embedding-2`) and triage/screen decisions (`gemini-decision-2`):

| Role | Default Harness | Default Model & Effort | Notes |
|---|---|---|---|
| `precision`, `design`, `atlas` | `agy` (Antigravity CLI) | `gemini-4-neon` (`high`) | Strict worktree-scoped read-only settings; `stream-json` read-span tracking. |
| `hunt`, `verify`, `recheck`, `consolidate`, `describe`, `check`, `check_deep`, `plan_group`, `reply` | `pi-claude-code` (Claude Code CLI) | `claude-opus-5-6` (`high`; the container config stays on `claude-opus-5-5` until its pinned CLI supports 5.6) | Subscription-only via vendored `vendor/pi-claude-code` with `isUsingOverage` guard. |

Any role can also run on OpenAI models through `pi-codex` (ChatGPT/Codex subscription, OAuth only, own `openai` quota pool). Run `bumblebee login openai-codex` once, then set e.g. `harness: pi-codex`, `model: gpt-6.3-astra` on the role.

Editing `harnesses.yml` automatically invalidates cached memo/carry entries for affected roles because `{ harness, model, effort }` is folded into every job key.

PRs are split into units of at most `BB_PLAN_CHARS` (`100000`) diff chars:
- **≤ 3 units (`BB_NUDGE_UNITS`)**: normal review.
- **4–8 units (`BB_MAX_UNITS`)**: full review with a "consider stacking" note.
- **> 8 units**: scanners and merge gate still run; AI review is skipped unless forced. Forced reviews are throttled to 1 active slot per quota pool to keep other PRs responsive.

**Rate limits are never silent.** A harness pool that is unavailable for more than ~2 minutes (rate limit, usage limit, billing or auth stop) ends the review instead of sleeping behind a "Reviewing…" check: the Check Run fails closed, names the model and when it is back, the review slot is freed, and a re-review of the same head is queued for that time. It reuses what the stopped review finished (whole stage-1 stages and each finished unit/chunk job). Only one re-review is scheduled per PR: a `@bumblebee review` or check re-run in the meantime replaces it, and a gate-only run (after a waiver) doesn't swallow it. After 6 such stops it asks for `@bumblebee review` instead. The local CLI stops the same way and tells you when to rerun (or waits, with `--wait`).

---

## Local Development

Requires **Node.js ≥ 24** and **pnpm 12**.

```sh
pnpm install && pnpm build:vendor
pnpm check && pnpm test
```

| Script | Description |
|---|---|
| `pnpm check` | Typecheck (`tsc --noEmit`), lint (`oxlint --type-aware`), and format check (`oxfmt --check`). |
| `pnpm format` | Format `src/`, `spikes/`, and `tests/` with `oxfmt`. |
| `pnpm test` | Run unit & integration tests (`node --test "tests/**/*.test.ts"`). |
| `pnpm tui` | Launch the interactive Bumblebee TUI on the current repo. |
| `pnpm run install:bin` | Install the `~/.local/bin/bumblebee` launcher so `bumblebee` works from any repo. |
| `pnpm build:vendor` | Compile vendored `vendor/pi-claude-code` provider. |
| `pnpm start` | Start the Bumblebee server locally (with Sentry instrumentation preload). |
| `pnpm spike:durable` | Run the `pi-durable` crash-semantics verification canary. |

### Reviewing a branch locally

`node src/cli.ts review` runs the same review a PR gets (scanners, AI funnel, gate, findings, Merge Confidence) on your branch and prints it. No GitHub App, webhook or server is involved, and your working tree is never touched.

```sh
node src/cli.ts review                      # HEAD against origin's default branch, full AI review
node src/cli.ts review --no-ai              # scanners, deterministic checks and the gate only (free)
node src/cli.ts review --base main --head feat --format md --out review.md
```

- **Uncommitted & committed work.** Plain `review` reviews committed work (`--base`/`--head`); pass `--working-tree` (`base..WIP`) or `--only-uncommitted` (`HEAD..WIP`) — or launch the TUI / `--agent` — to snapshot staged, unstaged, and guarded untracked changes directly into Bumblebee's bare mirror without touching your repo or `.git`.
- **Reviewing against another branch.** `--base` takes any commit: a parent branch for stacked work (`--base feat/parent`), your upstream to review only unpushed commits (`--base @{upstream}`), a tag or a sha. In the TUI, `b` opens a base picker that lists suggestions first (the base this branch's last review used, its upstream, its nearest parent branch, the default branch) with how many commits each would review; the launch card shows the commit and file count for the chosen base before you start. A branch's last-used base is restored when you reopen it.
- **Policy comes from the base**, as on GitHub: `.bumblebee/`, `CODEOWNERS` and scanner configs are read from `--base` (or the default base branch in `--only-uncommitted`), so a branch can't loosen its own review. A base with `enabled: false` turns the local review off too.
- **State & history** live in `~/.local/share/bumblebee` (or `$XDG_DATA_HOME/bumblebee`, or `BB_DATA_DIR`): logins, the OSV database, mirrors, resumable checkpoints (`local-runs/`), persisted review history & triage decisions (`local-history/`), and exported agent fix-specs (`exports/`). Pass `--no-history` to skip saving. The report is redacted like PR comments are.
- **Setup.** The report's "Setup" section lists what's missing. `bumblebee setup` fixes most of it. Security scanners (`betterleaks`, `opengrep`, `osv-scanner`) go on PATH or in the checkout's `.tools/`; a missing one fails the gate closed. A review that touches lockfiles downloads the OSV database first if it's missing or more than 48 hours old. AI mode refuses to start when a core role's model isn't signed in.
- **Cost and waits.** The AI review uses real model quota (the estimate is printed first). A rate-limited model stops the run with the time it's back; `--wait` waits for it instead. A per-minute rate limit (OpenAI's tokens-per-minute cap) is only a short pause: OCR resumes its session. Ctrl-C cancels cleanly. A run that stops (rate limit, failure, Ctrl-C) keeps what it finished, and running the same review again (same commits and flags) picks it up.
- **Progress.** While the AI stages run, a live line on stderr shows the step (finding issues, checking them, merging), each stage's count (hunters 3/8, OCR 76/120 files, verifier batches), unverified candidate counts, spend so far, the file being read and a self-correcting ETA range, or the pause and when it ends. Piped to a file, it prints a line per step and once a minute instead.
- **Exit code:** `0` gate passed, `1` gate failed, `2` the review couldn't finish.

### Repository Layout

```text
src/
  core/       Zero-dependency primitives (findings, PR keys, secret redaction, queues)
  config/     Env schema (Zod), compile-time constants, base-branch repo config loader
  agents/     Generic durable subagent runtime & tool/codemode wrappers
  models/     Provider setup, credential store, rate-limit admission, concurrency caps
  scanners/   Blocking (betterleaks, osv, opengrep) & advisory (zizmor, actionlint) scanners + circuit breaker
  review/     Review planning, funnel stages (OCR, hunt, design, verify, consolidate), checks, gate, rendering
  index/      Git blob batching, static import graph cache, OpenAI embeddings index
  atlas/      Living product map store, bundle sync, search/query, incremental editor, MCP server
  github/     GitHub App auth, Octokit port, diff anchoring, webhooks, idempotent outbox, learnings PR, reconciler
  durable/    pi-durable doc schemas, slot/queue table, event router, durable tasks
  admin/      Unix socket admin & interactive OAuth login protocols
deploy/       Setuid bb-runas helper (C), nightly SQLite/auth/atlas backup script, Caddyfile
rules/        Curated blocking opengrep rules and OSV probe manifests
docs/         Operational & feature guides
vendor/       Vendored pi-claude-code provider
```

---

## Documentation

- [`docs/setup.md`](docs/setup.md) — VM sizing, tool-user isolation, deployment, backups, Sentry, and tuning variables.
- [`docs/github-app.md`](docs/github-app.md) — GitHub App permissions, webhook events, branch rulesets, and pilot rollout.
- [`docs/scanners.md`](docs/scanners.md) — Scanner versions, fail-closed blocking policy, OSV DB refresh, and waivers.
- [`docs/checks.md`](docs/checks.md) — Writing custom `.bumblebee/checks/*.md` rules (LLM and `ast-grep`).
- [`docs/atlas.md`](docs/atlas.md) — Atlas living product map, laptop bootstrap, network ingress, and MCP client setup.
- [`docs/agent-loop.md`](docs/agent-loop.md) — Headless closed-loop agent review (`bumblebee review --agent`), exit codes, and reusable agent skill.

---

## License

All rights reserved. The code is public to read, but using, copying, changing or sharing it needs written permission. See [LICENSE](LICENSE). Vendored code in `vendor/pi-claude-code` keeps its MIT license.
