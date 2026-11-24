# Bumblebee

A self-hosted, single-VM GitHub App for automated pull request review, fail-closed security gating, and an optional cross-repo living product map (**Atlas**).

Bumblebee combines deterministic security scanners with a multi-stage AI review funnel on durable SQLite-backed execution (`pi-durable`).

---

## Features

- **Multi-stage AI review funnel** — Parallel reviewers (Multi model reviews precision review, codebase design review, per-repo focused checks) feed an evidence-backed Opus verifier and consolidator. Incremental pushes review only changed deltas and automatically recheck open findings.
- **Fail-closed security gate** — Blocks merges on new secrets (`betterleaks`), new high/critical or malicious dependency vulnerabilities (`osv-scanner` offline DB), curated high-precision security rules (`opengrep`), and repo-defined blocking `ast-grep` rules. Advisory workflow security (`zizmor`) and opt-in `actionlint` run alongside.
- **PR overview & Merge Confidence (1–5)** — Maintains a bounded overview block inside the PR description (optional Mermaid diagram, `CODEOWNERS` and high-risk path callouts) and a deterministic 1–5 Merge Confidence score, with opt-in auto-approval at 5/5.
- **Interactive PR workflow** — Responds to `@bumblebee` commands and replies in review threads, supports false-positive suppression, non-author waivers, and proposes accepted lessons via a rolling `bumblebee/learnings` PR.
- **Privilege-separated & crash-resilient** — Everything that touches PR content runs as an unprivileged `bbtool` user isolated from secrets and state; every review phase checkpoints to SQLite via `pi-durable`.
- **Atlas (optional, off by default)** — Cross-repo living product map (`features/*.md` + `glossary.yml`) updated on default-branch merges and served to coding agents over a Streamable HTTP MCP server (`:8008/mcp`).

---

## How a Review Works

```mermaid
flowchart TD
    Trigger["Webhook / 15-min reconciler"] --> Prep["Debounce & Prepare<br/>• Fetch PR into local git mirror + isolated worktree<br/>• Load trusted base/default-branch config (.bumblebee/, CODEOWNERS, scanner configs)<br/>• Split diff into Review Plan (≤100k chars/unit; skips generated/lock files; >8 units gated unless forced)"]

    Prep --> S1

    subgraph S1["Stage 1 — Parallel Analysis"]
        direction LR
        Scan["Security & Workflow Scanners<br/>betterleaks · osv-scanner · opengrep<br/>(+ advisory zizmor / opt-in actionlint)"]
        OCR["Native OCR Review<br/>Sol 6.2"]
        Hunt["Opus Hunter<br/>Opus 5.5<br/>1 conversation/unit"]
        Design["Codebase Design Review<br/>Sol 6.2 + embeddings<br/>+ Jev classifier"]
        Checks["Per-Repo Focused Checks<br/>LLM · ast-grep + LLM ·<br/>deterministic ast-grep"]
    end

    OCR --> Verify
    Hunt --> Verify
    Design --> Verify
    Checks -->|"advisory"| Verify
    Scan -->|"advisory"| Verify

    Verify["Stage 2 — Verification (Opus 5.5)<br/>• Refutes findings only by quoting code actually read<br/>• Scores severity as reach × impact"]
    Verify --> Consolidate["Stage 3 — Consolidation (Opus 5.5)<br/>• Deduplicates, ranks, and assigns inline vs summary<br/>• Cannot delete confirmed findings"]

    Scan -->|"blocking (bypasses Stages 2 & 3)"| Gate
    Checks -->|"blocking ast-grep"| Gate
    Consolidate --> Gate

    Gate["Gate, Ledger & Idempotent Publish<br/>• Compute pass/fail gate + deterministic 1–5 Merge Confidence<br/>• Publish Check Run, inline comments, sticky summary, and bounded PR description block"]
```

---

## Security & Trust Model

- **Base-branch policy** — `.bumblebee/`, `CODEOWNERS`, and scanner configs are always read from the target branch tip (or default branch for stacked PRs), never the PR head.
- **Isolated tool user (`bbtool`)** — Scanners, OCR, `ast-grep`, `rg`, and `jev.py` run as uid `10002` via the setuid helper `/usr/local/bin/bb-runas`. Startup fails closed if `bbtool` can read secrets, auth tokens, SQLite, or the GitHub App key.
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

4. **Log in to model providers, warm up the offline OSV DB, and verify health**:
   ```sh
   docker compose exec bumblebee node src/cli.ts login openai-codex
   docker compose exec bumblebee claude auth login
   docker compose exec -u bbtool bumblebee env -i HOME=/data/ocr-home PATH=/usr/local/bin:/usr/bin:/bin ocr auth login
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

### Operator CLI (`node src/cli.ts`)

| Command | Purpose |
|---|---|
| `status` | Prints provider auth state, OSV DB readiness, OCR config, Sentry state, and active tasks. |
| `login <provider>` | Runs interactive OAuth/device login (e.g. `openai-codex`). |
| `refresh-osv` | Refreshes the `/data/osv-db` offline vulnerability database (~260 MB). |
| `reconcile` | Runs an immediate catch-up sync across installed repositories. |
| `atlas <subcommand>` | Manage Atlas bundles & journal (`validate`, `push`, `pull`, `list`, `show`, `refresh`, `log`, `revert`). See [`docs/atlas.md`](docs/atlas.md). |

---

## Models & Size Limits

Bumblebee prefers subscription logins (Claude Code CLI + Codex OAuth) with optional same-model paid API fallbacks capped by a daily spend budget (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `TYPESAFE_API_KEY`):

| Role                                                           | Default Model                            | Notes                                                                                             |
| -------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Hunter, Verifier, Consolidator, Overview, Replies, Deep Checks | Opus 5.5 (`claude-code` → `anthropic`)   | Subscription primary; paid API fallback optional.                                                 |
| Native OCR & Codebase Design Review                            | Sol 6.2 high (`openai-codex` / `ocr`)    | Design check also uses OpenAI embeddings (`text-embedding-3-large`) and Jev (`TYPESAFE_API_KEY`). |
| Fast Focused Checks                                            | Sol 6.1 high (`openai-codex` → `openai`) | Per-repo `.bumblebee/checks/*.md`.                                                                |
| Atlas Incremental Editor                                       | Opus 5.5 (`claude-code` only)            | Subscription-only by default; override via `BB_ATLAS_*`.                                          |

PRs are split into units of at most `BB_PLAN_CHARS` (`100000`) diff chars:
- **≤ 3 units (`BB_NUDGE_UNITS`)**: normal review.
- **4–8 units (`BB_MAX_UNITS`)**: full review with a "consider stacking" note.
- **> 8 units**: scanners and merge gate still run; AI review is skipped unless forced. Forced reviews are throttled to 1 Opus + 1 Sol slot to keep other PRs responsive.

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
| `pnpm build:vendor` | Compile vendored `vendor/pi-claude-code` provider. |
| `pnpm start` | Start the Bumblebee server locally (with Sentry instrumentation preload). |
| `pnpm spike:durable` | Run the `pi-durable` crash-semantics verification canary. |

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
