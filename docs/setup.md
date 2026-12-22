# Bumblebee setup

## 1. Host
- One Linux VM with Docker **or** Podman, ≥4 vCPU and ≥8 GB RAM (CPU and memory are capped in `docker-compose.yml` via `BB_CPUS` / `BB_MEMORY`).
- macOS (dev): `brew install podman && podman machine init && podman machine start`. `docker-compose` and `podman compose` both work against the Podman socket.

## 2. GitHub App
See [`docs/github-app.md`](./github-app.md) for the full step-by-step setup and recommended branch ruleset. Summary:
- Permissions:
  - Contents: Read & write (only for pushing `bumblebee/*` branches; restrict pushes with a repository ruleset);
  - Pull requests: RW;
  - Checks: RW;
  - Issues: RW;
  - Metadata: R.
- Events: `pull_request`, `issue_comment`, `pull_request_review_comment`, `check_run`, `push`, `installation`, `installation_repositories`. (Merge queues aren't supported yet: Bumblebee doesn't handle `merge_group`, so don't make it a required check on a branch that uses a merge queue.)
- Save the private key as `secrets/github-app.private-key.pem` and the webhook secret as `secrets/github-webhook-secret.txt`. Set `GITHUB_APP_ID` and `BB_BOT_LOGIN` in `.env`.

## 3. Configure
```sh
cp .env.example .env        # fill in GITHUB_APP_ID and the ingress settings
mkdir -p secrets            # private key + webhook secret (never commit)
```
The container runs as uid 10001 and Compose bind-mounts file secrets with their host ownership and mode, so make them
readable by that uid without making them world-readable:
```sh
# Docker or rootful Podman:
sudo chown 10001 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
sudo chmod 0400 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
# Rootless Podman (maps container uid 10001 into a host subuid):
# podman unshare chown 10001 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
# chmod 0400 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
```
The image creates `/data` owned by uid 10001 (group `bbtool`, mode 0750), so a fresh `bb-data` volume works as is.
A volume created by an older image, or a bind mount, needs a one-time fix: ownership to the server user, and the
review checkouts handed to the tool group (the server sets the rest on start):
```sh
docker compose run --rm -u 0 bumblebee sh -c 'chown -R 10001:10001 /data && chgrp 10002 /data && chmod 0750 /data \
  && rm -rf /data/worktrees/* && chgrp -R 10002 /data/mirrors && chmod -R g+rX,g-w /data/mirrors'
```

### Tool user
Everything that reads PR content (scanners, OCR, ast-grep, ripgrep, jev.py) runs as `bbtool` (uid 10002) through
the setuid helper `/usr/local/bin/bb-runas`, which only the server user may run. bbtool can read mirrors and worktrees
and write only to scratch, `/data/osv-db`, `/data/jev-cache` and `/data/ocr-home`; it can't read `/data/auth`, the
SQLite DB, the index/atlas or the GitHub App key. On start the server checks this and refuses to start if it doesn't
hold. So don't run the container with `no-new-privileges` (or a `nosuid` mount for `/usr/local/bin`): that disables
the helper. Unset `BB_TOOL_RUNAS` only for local development.
Compose pins the server to port 3000 (Caddy and the healthcheck dial it); don't set `BB_PORT` in `.env`.

## 4. Start (paused first on initial deploy)
Set `BB_PAUSED=1` in `.env` for first boot so webhooks are accepted but no reviews start until logins and the OSV offline DB are ready:
```sh
docker compose --profile cloudflared up -d --build      # or: --profile caddy (needs BB_DOMAIN + ports 80/443)
# Podman: podman compose --profile cloudflared up -d --build
docker compose logs -f bumblebee                        # confirm "tools run as the tool user" and "bumblebee listening"
```
Only `POST /webhooks` on port `3000` is exposed publicly. `/healthz` and the admin sockets stay internal. When Atlas is enabled (`BB_ATLAS_ENABLED=1`), its unauthenticated MCP server listens on its own dedicated port (`BB_MCP_PORT=8008`) for Tailscale Serve or Cloudflare Access — see `docs/atlas.md` (be sure to set `BB_MCP_ALLOWED_HOSTS`).

## 5. Model logins, OSV warm-up & unpause (inside the container; credentials live in `/data`)
```sh
docker compose exec bumblebee node src/cli.ts login openai-codex   # ChatGPT/Codex subscription (only for roles on `pi-codex`)
docker compose exec bumblebee claude auth login                    # Claude subscription via Claude Code CLI
# Scrubbed env so bbtool never inherits .env API keys during interactive login:
docker compose exec -u bbtool bumblebee env -i HOME=/data/ocr-home PATH=/usr/local/bin:/usr/bin:/bin ocr auth login
docker compose exec bumblebee node src/cli.ts refresh-osv          # downloads ~260 MB offline vuln DB (required before first lockfile PR)
docker compose exec bumblebee node src/cli.ts status               # confirm providers, osvDb.ready === true, and ocr.homeInitialized / apiKeyConfigured
```
- OCR keeps its own config, login and sessions in `/data/ocr-home` (it runs as `bbtool`, so it can't use the
  server's credentials). Either log in with ChatGPT (above), or use the API route: set `OPENAI_RESPONSES_API_KEY` in `.env`. With that key
  set, Bumblebee runs OCR on its built-in `openai-responses` provider (`--provider openai-responses`), whatever OCR's
  own config says; without it, OCR uses its own login. OCR then runs 2 groups at a time (per-minute token limits). The tool user
  necessarily sees that key, since OCR makes the calls. (`status` reports `ocr.homeInitialized` / `ocr.configPresent` / `ocr.apiKeyConfigured`; run `docker compose exec -u bbtool bumblebee env -i HOME=/data/ocr-home PATH=/usr/local/bin:/usr/bin:/bin ocr auth status` to verify the ChatGPT login directly.)
- `OPENAI_API_KEY` (`.env`): the design check's similarity index (text-embedding-3-large @1024; ~$1 for a 1.7k-file repo, kept at the default branch) and a paid fallback. Each review searches it as it is at the PR's head: files that differ from the indexed commit (a stack's earlier PRs, the PR itself) are re-chunked and embedded once (cached by content), so earlier stacked changes are found and deleted code isn't.
  Put it in its own OpenAI project with a monthly budget cap.
- `TYPESAFE_API_KEY` (`.env`): Jev classifier for the design check (triage + screening).
- `ANTHROPIC_API_KEY` (optional): paid Claude fallback when the Claude Code subscription is rate-limited.
- `BB_ANTHROPIC_MODE` / `BB_OPENAI_MODE` (`auto` | `subscription` | `api`, default `auto`): how each vendor is reached. `subscription` never touches a paid key; `api` uses only the key (and fails at startup without it); `auto` is the login with the key as fallback. See README "Vendor modes".
- Use **dedicated bot seats** for subscriptions where possible.
- Once `status` looks good, flip `BB_PAUSED=0` in `.env` and apply it:
  ```sh
  docker compose --profile cloudflared up -d            # or: --profile caddy
  ```
  > **Open-PR backlog note:** Once unpaused, the 15-minute reconciler queues a full AI review for every unseen open non-draft PR across installed repos (no age filter; ~$10 / ~36 min per PR). Start with 1–2 pilot repos that have few open PRs.

## 6. Operate
- Kill switch: `BB_PAUSED=1` in `.env`, then `docker compose --profile <profile> up -d`. Webhooks are still accepted, but no reviews start. If paused for more than 48 hours, run `docker compose exec bumblebee node src/cli.ts refresh-osv` before unpausing (the reconciler doesn't refresh the OSV DB while paused, so stale DBs fail closed on lockfile PRs).
- Manual catch-up sync (warning: queues full AI reviews for every unseen open non-draft PR across installed repos):
  ```sh
  docker compose exec bumblebee node src/cli.ts reconcile
  ```
- Go-live smoke test (on a pilot repo, advisory-only before enabling branch protection):
  1. Open a draft PR → verify HTTP `202` in GitHub App **Recent Deliveries** and neutral `Bumblebee (draft)` Check Run.
  2. Mark it ready → verify `Bumblebee` Check Run completes, sticky summary + bounded PR description + Merge Confidence render.
  3. Comment `@bumblebee review` → verify `eyes` reaction and re-review; reply in a Bumblebee review thread → verify bot reply.
  4. If Atlas is enabled, verify from a client machine on the tailnet (or with Cloudflare Access service token env vars `CF_ACCESS_CLIENT_ID` & `CF_ACCESS_CLIENT_SECRET`):
     - `node src/cli.ts atlas list --url https://<your-atlas-host>` (or `curl -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" https://<your-atlas-host>/healthz`).
- Backups: `/data` holds SQLite (`bumblebee.sqlite`), **plaintext** OAuth subscription tokens (`/data/auth`), and `/data/atlas` (nothing is encrypted by Bumblebee on disk). Run [`deploy/backup.sh`](../deploy/backup.sh) on a nightly cron (takes a single read-only `VACUUM INTO` snapshot staged in `0700` `/data/run`, bundles `bumblebee.sqlite` + `/data/auth` + `/data/atlas` into a `0600` local tarball, and prunes old archives):
  ```cron
  0 3 * * * /path/to/bumblebee/deploy/backup.sh
  ```
  Encrypt backup archives with `age`, `restic`, or `gpg` before transferring them off-host. `/data/ocr-home` is not included (re-run `ocr auth login` after a restore).
- Upgrades: `git pull && docker compose --profile <profile> up -d --build`. In-flight durable tasks resume from their last checkpoint after restart.

### Monitoring & Sentry (optional)
Error reporting is disabled when neither `SENTRY_DSN` nor `SENTRY_DSN_FILE` is set. In production, prefer mounting the DSN as a Docker secret (`SENTRY_DSN_FILE=/run/secrets/sentry_dsn`) rather than a plain `.env` variable so only the server process can read it (`selfCheck` verifies `bbtool` cannot read it, and `SENTRY_*` vars are also stripped from Claude Code child processes):
```sh
printf '%s\n' "https://<key>@<org>.ingest.sentry.io/<project>" > secrets/sentry-dsn.txt
sudo chown 10001 secrets/sentry-dsn.txt && sudo chmod 0400 secrets/sentry-dsn.txt
```
Uncomment the `SENTRY_DSN_FILE` and `sentry_dsn` entries in `docker-compose.yml` (or set `SENTRY_DSN` in `.env` for local testing). Optional variables:
- `SENTRY_ENVIRONMENT`: environment tag (defaults to `NODE_ENV` or `development`).
- `SENTRY_RELEASE`: release identifier (can also be baked at build time via `docker compose build --build-arg SENTRY_RELEASE=$(git rev-parse --short HEAD)`).
- `SENTRY_ENABLE_LOGS=1`: opt-in forwarding of `warn`/`error`/`fatal` Pino logs to Sentry Logs (off by default; redacted Pino breadcrumbs still attach to error events).

Privacy guarantees: Sentry `dataCollection` disables user PII, cookies, HTTP bodies, query params, AI/MCP payloads, and stack frame locals, incoming HTTP request bodies are never buffered (`maxRequestBodySize: "none"`), request headers are filtered to an allowlist, and all event fields, breadcrumbs, and logs pass through Bumblebee's secret-key and regex redactor (`src/core/redact.ts`). Confirm Sentry is active via `docker compose exec bumblebee node src/cli.ts status` (`sentry.enabled === true`).

### Review size and cost
Every PR is split once into a **review plan**: units of at most `BB_PLAN_CHARS` (100,000) characters of diff, grouped
by import links and directories. OCR, the Opus hunter (one conversation per unit), design review and LLM focused checks
all read through it (the hunter in batches of at most 12 files to read per conversation, so a big unit doesn't run out of
turns), and the summary's "Not fully reviewed" line names any unit a stage should have read and didn't.
Files the Opus hunter and OCR both missed are read whole (from the merge base, by the hunter) on the next incremental
review, also when that push touches them again; until then the summary names them.

| Units | What happens | Full review (time and cost grow with the files read: ~0.3–0.4 min and ~$0.30 per file, all models, at list price on API keys) |
|---|---|---|
| ≤ `BB_NUDGE_UNITS` (3, ~6k changed lines) | Normal review. | e.g. 40 files ~10–20 min, 120 files ~25–50 min |
| ≤ `BB_MAX_UNITS` (8, ~16k lines) | Full review, with "This PR is large (N units, about X min). Consider stacking." at the top. | e.g. 250 files ~50–100 min |
| more | **No AI review** unless forced. The summary says why, which directories make it big, and how to fix it. Scanners, deterministic checks and the merge gate run as usual; size never fails the check. | e.g. a forced 40-unit, 1,200-file review (one conversation at a time): ~8–16 h |

- **Forcing a review above the limit**: a writer comments `@bumblebee review --force` (that commit only: a later push
  is gated again), or adds the label `bumblebee:force-review` (every push while the label stays). Only a label added by
  someone with write access counts (triage users can label too); a label added while Bumblebee missed the webhook
  counts only once it is re-added. Each review checks that the label is still on the PR (a removal Bumblebee missed
  stops forcing at the next review). The forced review's summary shows its estimated and actual time and cost.
- **Fairness**: a forced review runs at most one Opus and one Sol conversation at a time, so the other `claude-code`
  slot stays free for other PRs and replies. It still holds one review slot (of `BB_MAX_REVIEWS`, default 4) for its
  whole run, about 12 h at 40 units. Reviews within the limit use both Opus slots.
- **OCR coverage** is OCR's own per-file account: `ocr review --preview` (no model) lists what it will review and why it
  excludes the rest, and its run manifest says which files it completed. OCR's scope (docs, binaries, deleted files,
  `exclude`) is not a gap; a file OCR skips as too large is read by the Opus hunter and noted in the telemetry.
- The estimates come from one calibration run (8 units: 74 min, ~$27); the telemetry shows actual cost per review.

| Variable | Default | Meaning |
|---|---|---|
| `BB_PLAN_CHARS` | 100000 | Characters of diff per unit (min 20000). |
| `BB_NUDGE_UNITS` | 3 | Above this, the "large PR" note (0: no note). |
| `BB_MAX_UNITS` | 8 | Above this, no AI review unless forced (0: no limit). |
| `BB_HUNT_PARALLEL` | 4 | Hunter conversations at a time (admission caps Opus at 2). |
| `BB_DESIGN_PARALLEL` | 3 | Design conversations at a time. |
| `BB_CHECK_PARALLEL` | 2 | LLM focused-check jobs at a time, across checks. |
| `BB_OCR_TIMEOUT_MIN` | 30 + 3 per unit, ≤ 180 | OCR's task budget in minutes (0: unlimited). |

Invalid values (not a whole number, or below the minimum) fail startup fast.

## Pinned components (bump deliberately)
| Component | Version | Verified by |
|---|---|---|
| Node | 24.22.3 (image) | official image tag |
| betterleaks | 1.10.1 | sha256 from upstream `checksums.txt` |
| osv-scanner | 2.7.1 | sha256 from upstream `osv-scanner_SHA256SUMS` |
| opengrep | 2.0.0 | sha256 recorded by us (upstream publishes sigstore sig/cert only) |
| actionlint | 1.7.12 | sha256 from upstream `checksums.txt` |
| zizmor | 1.32.0 | sha256 recorded by us |
| ast-grep | 0.51.3 | npm version pin (lockfile) |
| open-code-review (ocr) | 1.13.13 | npm version pin |
| Claude Code CLI | 2.1.328 | npm version pin; auto-update disabled |
| pi-durable / pi-ai / chord / pi-schema | 1.10.0 | exact npm pins + lockfile |
| pi-claude-code | git `53f46bb` | vendored source, compiled in the image; local patches: `SENTRY_*` env filter (`claude-cli.ts`), Opus 5.6 and exact Opus IDs (`model-catalog.ts`) |

## Per-repo configuration (`.bumblebee/` on the default branch)
```yaml
# .bumblebee/config.yml (all optional)
enabled: true
minSeverity: medium        # AI findings below this go to the summary, not inline
maxInline: 15              # optional cap on inline AI comments (off by default)
exclude: ["vendor/**", "**/generated/**"]   # never reviewed or reported on (see below)
ai: true
checks: { design: true }
scanners: { zizmor: true, actionlint: false }  # security scanners can't be disabled
background: "Payments service; money is integer cents."
description:
  enabled: true            # maintain a bounded Bumblebee overview block in the PR description
  diagram: true            # render a native Mermaid diagram when helpful
  humanReview: true        # include "Needs human review" (risky paths, CODEOWNERS, coverage gaps, judgment calls)
  humanPaths: ["**/auth/**", "**/*migration*/**", "**/db/migrate/**", "**/{infra,terraform,deploy,k8s,helm}/**", "**/Dockerfile*", ".github/dependabot.yml"]
  respectCodeowners: true  # reads .github/CODEOWNERS, CODEOWNERS, or docs/CODEOWNERS from base/default branch
confidence:
  show: true               # show the deterministic 1–5 Merge Confidence score in the PR description & summary
  autoApprove: false       # opt-in: approve the PR at 5/5 when every auto-approval condition holds (see below)
```

**PR overview & Merge Confidence (1–5):**
- Bumblebee writes only between `<!-- bb:description:start -->` and `<!-- bb:description:end -->`, leaving author-written text outside the markers untouched. GitHub's `PATCH /pulls/{number}` endpoint has no conditional `If-Match`/ETag check, so Bumblebee re-reads the live PR body immediately before patching and skips no-op updates, though a concurrent manual edit in the brief window between that read and write could still race.
- For stacked PRs, config and `CODEOWNERS` are read from the repo's default branch (not the parent PR's branch) for trust-boundary safety.
- Confidence bands are deterministic: `5/5` (nothing open above low + full coverage), `4/5` (medium issues open), `3/5` (high open, or capped at `3/5` when not fully AI-reviewed), `2/5` (open critical or ≥2 highs), `1/5` (merge gate failed or severe multi-critical/high issues). Open findings touched or resolved on later pushes are rechecked by Opus automatically.

**Auto-approval (`confidence.autoApprove`, off by default):** Bumblebee submits an APPROVE review on the head commit only when all of these hold:
- Merge Confidence is `5/5`, the merge gate is `success` (not neutral/paused), and AI review coverage is full.
- No human-review trigger is unmet: built-in policy paths and `humanPaths` always block it (even with `description.humanReview: false`). A `CODEOWNERS` trigger is met once an individually listed owner with write access (not the author, not a team or email) has approved the same head commit.
- The PR is open, not a draft, from a branch in the same repository (not a fork), and authored by a non-bot user with write access.
- Every file the PR touches was AI-reviewed: any generated, lock, build, or `exclude`d file anywhere in the PR blocks auto-approval (checked over the whole PR, also on incremental pushes; a rename counts as touching both paths).
- Every focused check completed, the base-branch config loaded without errors (a broken config always turns auto-approval off), and no reviewer has an outstanding "changes requested" review.
- A writer's waiver of a blocking finding counts as cleared, so a waived PR can still be auto-approved.

A new review starts by withdrawing any Bumblebee approval of an earlier commit, a failed review withdraws it, and disabling Bumblebee for the repo withdraws it. On every later review where any condition fails (including a lower score, a new push, or the repo turning the option off), Bumblebee dismisses its own standing approval. Approval is re-checked against the live head right before it is submitted. A "no findings" result is AI output over PR content the author controls, so treat auto-approval as a convenience for low-risk repos, not a substitute for required human review. Also enable **Dismiss stale pull request approvals when new commits are pushed** in branch protection, so an approval never outlives its commit if a later review fails before publishing. Before relying on it, confirm on a test repo that the App's approval counts toward your required reviews and that the App can dismiss its own reviews with `Pull requests: write`.

Scope: general lint and type checking belong to the repo's own CI, not to Bumblebee. Bumblebee only runs analysis
whose findings need triage and noise control: secrets, vulnerable dependencies, curated security rules (blocking),
and zizmor for workflow security. actionlint (workflow lint) is off unless a repo turns it on.
`exclude` is how to mark vendored, third-party, generated or reference-only code, so it produces no findings:
- Excluded files get no AI review (OCR, the Opus hunter, design review), no focused checks, and no opengrep, osv,
  zizmor or actionlint scan. Reviewers can still read them as context, and the verifier and hunter are told that a
  caller that exists only in excluded code doesn't make a path common.
- Secret scanning (betterleaks) still covers them: a secret committed in vendored code is still leaked, and `exclude`
  is not a way around the gate.
- Globs are matched against repo-root-relative paths: `*` doesn't cross `/`, `**` does, `?` is one character, and
  `{a,b}` gives alternatives. `*.py` matches only at the root; use `**/*.py` for any depth.

- `.bumblebee/review.md`: free-form review notes for this repo (system prompt).
- `.bumblebee/learnings.md`: accepted learnings (maintained via the rolling `bumblebee/learnings` PR).
- `.bumblebee/checks/*.md`: focused checks. See `docs/checks.md`.

## Commands (PR comments)
- `@bumblebee review`: full re-review (write access required).
- `@bumblebee review --force`: full review even above the size limit, for the current commit (write access required).
  The label `bumblebee:force-review` does the same for every push while it stays.
- `@bumblebee waive <fp> <reason>`: waive a blocking finding (write access, not the PR author).
- `@bumblebee atlas [feature]`: show Atlas features or a single-repo feature page (when `BB_ATLAS_ENABLED=1`; see `docs/atlas.md`).
- Replies in Bumblebee threads are answered. "False positive" on an AI finding suppresses it for this PR.

## Local development
```sh
pnpm install && pnpm build:vendor
pnpm check && pnpm test
node src/cli.ts review --no-ai   # review this branch locally (see README "Reviewing a branch locally")
```
- Local reviews keep their state in `~/.local/share/bumblebee` (override with `BB_DATA_DIR`), never `/data`. With no
  server running, `login <provider>` and `refresh-osv` act on that directory.
