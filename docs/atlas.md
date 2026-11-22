# Bumblebee Atlas (Phase 1): Living Product Map + MCP

Atlas is Bumblebee's **product-first, cross-repo living knowledge base**: unified pages for product features and domain subsystems (`features/<slug>.md`) plus a domain glossary (`glossary.yml`), kept current automatically as code merges to default branches and served over a **Streamable HTTP MCP server** (`:8008/mcp`).

> **Phase 1 scope:** Atlas powers local coding agents (via MCP), human lookup (`bumblebee atlas`), and PR lookup (`@bumblebee atlas`). Wiring Atlas into Bumblebee's automated PR review funnel is Phase 2.

---

## 1. Enable / Disable Switches

Atlas is **off by default** (`BB_ATLAS_ENABLED=0`).

### Server-wide (`.env`)
| Variable | Default | Meaning |
|---|---|---|
| `BB_ATLAS_ENABLED` | `0` | Master switch. When `0`, MCP does not start, `push` webhooks do not queue Atlas work, and `@bumblebee atlas` says Atlas is disabled. |
| `BB_MCP_ENABLED` | follows `BB_ATLAS_ENABLED` | Set `0` to run merge tracking without starting the MCP HTTP listener. |
| `BB_MCP_HOST` | `127.0.0.1` (`0.0.0.0` in Compose) | Bind host for the MCP + bundle sync listener. Must never be exposed publicly without an access proxy. |
| `BB_MCP_PORT` | `8008` | Dedicated MCP port (must differ from `BB_PORT`). |
| `BB_MCP_ALLOWED_ORIGINS` | empty | Comma-separated browser `Origin` allowlist (`Origin` headers from non-listed origins are rejected with `403`, and non-JSON `POST`s with `415`). Native MCP clients/CLIs send no `Origin`. |
| `BB_MCP_ALLOWED_HOSTS` | empty | Comma-separated extra `Host` header allowlist (beyond `localhost`, `127.0.0.1`, `[::1]`, `bumblebee`, and hosts derived from `BB_MCP_ALLOWED_ORIGINS`) to block DNS rebinding across GET and POST routes. |
| `BB_MCP_USER_HEADER` | unset | Optional proxy header for advisory attribution on pins/corrections (e.g. `Cf-Access-Authenticated-User-Email` or `Tailscale-User-Login`). |
| `BB_ATLAS_AUTO_UPDATE` | `seeded` | `seeded`: LLM editor updates only repos already present in Atlas when merged code hits mapped paths/neighbors. `all`: also allows lazy edits on unseeded repos. `off`: deterministic rename/deletion/staleness tracking only. |
| `BB_ATLAS_DEBOUNCE_MS` | `60000` | Coalescing window for bursts of merges/pushes to default branch. |
| `BB_ATLAS_STALE_TOUCHES` | `3` | Touches on a slice without LLM verification before marking `stale: true`. |
| `BB_ATLAS_PROVIDER` / `BB_ATLAS_MODEL` / `BB_ATLAS_EFFORT` | `claude-code` Opus (`medium`) | Subscription-only by default so Atlas never spends paid fallback API budget unless configured explicitly. |

### Per-repo opt-out (`.bumblebee/config.yml` on default branch)
```yaml
atlas: false   # defaults to true; fails closed if ai: false or enabled: false
```
Opted-out repos are skipped by `bb.atlas.merge`, hidden from MCP queries, and rejected on MCP/bundle writes.

---

## 2. Network & Ingress (No Auth in Bumblebee)

Atlas assumes every engineer behind your private ingress may read all enrolled repos. **Bumblebee intentionally implements no auth on port `8008`** — isolate it at the network layer:

- **Personal (Tailscale Serve):**
  1. Uncomment `ports: ["127.0.0.1:8008:8008"]` in `docker-compose.yml`.
  2. Run `tailscale serve --bg http://127.0.0.1:8008`.
  3. Set `BB_MCP_ALLOWED_HOSTS=<machine>.<tailnet>.ts.net` in `.env` (required — Bumblebee validates the `Host` header against DNS rebinding and returns `403 host not allowed` for unlisted hostnames).
  4. Set `BB_MCP_USER_HEADER=Tailscale-User-Login` (optional).
- **Company (Cloudflare Tunnel + Cloudflare Access):**
  1. Keep `hooks.company.com -> http://bumblebee:3000` (public, webhook signature verified).
  2. Add a private tunnel hostname `atlas.company.com -> http://bumblebee:8008` protected by a **Cloudflare Access** policy (SSO + service tokens for CLI/CI).
  3. Set `BB_MCP_ALLOWED_HOSTS=atlas.company.com` in `.env` (required — Cloudflare Tunnel forwards `Host: atlas.company.com`, which is rejected with `403 host not allowed` unless listed).
  4. Set `BB_MCP_USER_HEADER=Cf-Access-Authenticated-User-Email` (optional).

Never mount `/mcp` or `/atlas/*` onto port `3000` or `deploy/Caddyfile`.

---

## 3. Laptop Bootstrap Playbook

Waiting for 50 merged PRs leaves Atlas half-empty. Instead, synthesize the initial map on your laptop using your local coding agent (Claude Code, Codex, or T3 Code) across your checked-out repos, review the Markdown/YAML files, and push once.

### Folder format
```text
atlas-draft/
  features/
    checkout.md
    auth.md
  glossary.yml
```

Minimal `features/checkout.md`:
```markdown
---
slug: checkout
title: Checkout & Order Capture
summary: End-to-end cart checkout, payment intent capture, and order confirmation.
kind: product   # product | subsystem
tags: [payments, orders]
dependsOn: [auth]
repos:
  acme/web-app:
    paths: ["src/features/checkout/**", "src/pages/CheckoutPage.tsx"]
    symbols: ["useCheckoutFlow", "CheckoutForm"]
    verifiedSha: "<HEAD sha on main>"
  acme/backend-api:
    paths: ["src/api/checkout/", "src/services/orders/capture.ts"]
    symbols: ["createCheckoutSession", "capturePaymentIntent"]
    verifiedSha: "<HEAD sha on main>"
---

## User & System Flows
1. ...

## Business Rules & Invariants
- ...
```

### Synthesis Prompt (paste into your local agent)
> Read the repos in this workspace (starting from READMEs, route/API definitions, core services, and database models). Produce a **product-first** Atlas draft in `./atlas-draft/`:
> 1. Group capabilities into unified `features/<slug>.md` files (10-30 pages max, combining frontend + backend + worker repos for shared features, using `kind: product` for user-facing flows and `kind: subsystem` for internal platform capabilities).
> 2. Every file must have valid YAML frontmatter (`slug`, `title`, `summary`, `kind`, `tags`, `dependsOn`, `repos.<owner/repo>.paths`, `repos.<owner/repo>.symbols`, `repos.<owner/repo>.verifiedSha` from `git rev-parse HEAD`). Use exact paths, trailing `/` for directory prefixes, or `**` globs.
> 3. Keep the body crisp: User/System Flows, Business Rules & Invariants, and Cross-Repo Contracts. Cite only symbols and invariants you actually read in code.
> 4. Create `glossary.yml` with canonical domain terms, aliases, meanings, linked feature slugs, and code refs.
> 5. When done, run `node /path/to/bumblebee/src/cli.ts atlas validate ./atlas-draft` and fix any errors.

### Validate, Push, Pull, Audit & Revert
```sh
export BB_ATLAS_URL=https://atlas.company.com   # or http://127.0.0.1:8008 / Tailscale URL
# Optional (if behind Cloudflare Access with a service token):
# export CF_ACCESS_CLIENT_ID=<id>
# export CF_ACCESS_CLIENT_SECRET=<secret>

# Validate offline
node src/cli.ts atlas validate ./atlas-draft

# Preview / push to Bumblebee
node src/cli.ts atlas push ./atlas-draft --dry-run
node src/cli.ts atlas push ./atlas-draft

# Pull latest VM-updated bundle back to disk
node src/cli.ts atlas pull ./atlas-draft

# Inspect or revert any automated/MCP mutation using the append-only journal
node src/cli.ts atlas log --limit 20
node src/cli.ts atlas revert j-0123456789ab
```

---

## 4. Connecting Coding Agents via MCP

Point your MCP client at the Streamable HTTP endpoint `http://127.0.0.1:8008/mcp` (or your Tailscale/Cloudflare URL):

**Claude Code (`~/.claude.json` or `.mcp.json`):**
```json
{
  "mcpServers": {
    "bumblebee-atlas": {
      "type": "http",
      "url": "https://atlas.your-tailnet.ts.net/mcp"
    }
  }
}
```

**Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.bumblebee_atlas]
url = "https://atlas.your-tailnet.ts.net/mcp"
```

### Exposed MCP Tools
- **Read:** `atlas_list`, `atlas_get`, `atlas_search`, `atlas_for_paths`, `atlas_blast_radius`, `atlas_glossary`
- **Correct & Maintain:** `atlas_pin_note`, `atlas_unpin_note`, `atlas_correct`, `atlas_refresh`
- **Synthesis / Upsert:** `atlas_upsert_feature`, `atlas_upsert_glossary`

### GitHub PR Comments (Open PRs)
On any open PR in an enabled repo, users with repo read access or higher can run:
- `@bumblebee atlas` — lists features touching that repository
- `@bumblebee atlas <slug-or-query>` — replies with that repository's single-repo Atlas slice (never leaking other repos' paths or PRs)
