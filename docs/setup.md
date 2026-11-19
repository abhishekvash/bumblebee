# Bumblebee setup

## 1. Host
- One Linux VM with Docker **or** Podman, ≥4 vCPU and ≥8 GB RAM (CPU and memory are capped in `docker-compose.yml` via `BB_CPUS` / `BB_MEMORY`).
- macOS (dev): `brew install podman && podman machine init && podman machine start`. `docker-compose` and `podman compose` both work against the Podman socket.

## 2. GitHub App (created in M1; see `docs/github-app.md` once it exists)
- Permissions:
  - Contents: Read & write (only for pushing `bumblebee/*` branches; restrict pushes with a repository ruleset);
  - Pull requests: RW;
  - Checks: RW;
  - Issues: RW;
  - Metadata: R.
- Events: `pull_request`, `issue_comment`, `pull_request_review_comment`, `check_run`, `push`, `installation`, `installation_repositories`, plus `merge_group` if you use merge queues.
- Save the private key as `secrets/github-app.private-key.pem` and the webhook secret as `secrets/github-webhook-secret.txt`. Set `GITHUB_APP_ID` in `.env`.

## 3. Configure
```sh
cp .env.example .env        # fill in GITHUB_APP_ID and the ingress settings
mkdir -p secrets            # private key + webhook secret (never commit)
```

## 4. Start
```sh
docker compose --profile cloudflared up -d --build      # or: --profile caddy (needs BB_DOMAIN + ports 80/443)
# Podman: podman compose --profile cloudflared up -d --build
```
Only `POST /webhooks` is exposed publicly. `/healthz` and the admin sockets stay internal.

## 5. Model logins (run inside the container; credentials live in the `/data` volume)
```sh
docker compose exec bumblebee node src/cli.ts login openai-codex   # ChatGPT/Codex subscription (primary)
docker compose exec bumblebee claude auth login                    # Claude subscription via Claude Code CLI
docker compose exec bumblebee node src/cli.ts status                # shows which providers are configured
```
- Optional API-key fallbacks go in `.env`: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`. `OPENAI_API_KEY` is also used for embeddings (M7).
- Use **dedicated bot seats** for subscriptions where possible (see the subscription ToS risk in `PLAN.md`).

## 6. Operate
- Kill switch: `BB_PAUSED=1` in `.env`, then `docker compose up -d`. Webhooks are still accepted, but no reviews start.
- Backups: `/data` holds SQLite, credentials, and the atlas/index. Back it up nightly using `sqlite3 .backup` (not a file copy of a WAL DB).

## Pinned components (bump deliberately)
| Component | Version | Verified by |
|---|---|---|
| Node | 24.22.3 (image) | official image tag |
| betterleaks | 1.10.1 | sha256 from upstream `checksums.txt` |
| osv-scanner | 2.7.1 | sha256 from upstream `osv-scanner_SHA256SUMS` |
| opengrep | 2.0.0 | sha256 recorded by us (upstream publishes sigstore sig/cert only) |
| open-code-review (ocr) | 1.13.13 | npm version pin |
| Claude Code CLI | 2.1.328 | npm version pin; auto-update disabled |
| pi-durable / pi-ai / chord / pi-schema | 1.5.2 | exact npm pins + lockfile |
| pi-claude-code | git `d5b5e04` | vendored source, compiled in the image |
