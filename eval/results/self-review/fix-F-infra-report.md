# F-infra report

Branch: `fix-f-infra` (worktree `/Users/abhishekvash/orca/workspaces/bumblebee/fix-f-infra`), on top of `28ffa56`.

## Verdict table

| ID | Verdict | Reason | Commit |
|---|---|---|---|
| 1 | REAL | `.tools/` is gitignored but was not in `.dockerignore`. Added `.tools`. | e297252 |
| 2 | DUPLICATE of 1 + 3 | | e297252 |
| 3 | REAL | `/data` is gitignored, but `.dockerignore` only excluded `*.sqlite*`. Added `data`, and also `.env.*`. | e297252 |
| 4 | DUPLICATE of 5 | | e297252 |
| 5 | REAL | `.gitignore` covered only `.env`. Added `.env.*` and `!.env.example` (checked with `git check-ignore`). | e297252 |
| 6 | NOT A BUG | Snapshot artefact: `pnpm-lock.yaml` is tracked (`git ls-files pnpm-lock.yaml`). | |
| 7 | NOT A BUG (main claim); its "also" L110 note is a DUPLICATE of 15 | Snapshot artefact: `vendor/pi-claude-code/{tsconfig.json,src/*.ts,src/inert-mcp.mjs}` are tracked. | |
| 8 | DUPLICATE of 7 | Snapshot artefact. | |
| 9 | NOT A BUG | Checked with `npm view`. Every dependency of ocr@1.13.13, claude-code@2.1.328 and fallow@3.44.0 is an exact pin: platform binaries pinned to the same version, plus `detect-libc` 2.1.2. None of those has dependencies of its own, so nothing floats on rebuild. A dedicated lockfile would only add integrity hashes. That is a possible hardening step, but not a reproducibility bug. | |
| 10 | DUPLICATE of 9 | | |
| 11 | REAL, not fixable in scope | Nothing in `src/` switches to uid 10002 (`rg bbtool\|10002 src` finds nothing). Scanners and tool I/O run as the server uid, which can read `/data/auth`, so PLAN.md §201/§370 is not enforced. I only corrected the Dockerfile comment so it no longer claims the boundary exists. See "Needs another area". | 129c164 (comment only) |
| 12 | DUPLICATE of 13 | | 129c164 |
| 13 | REAL | The runtime copied the `--prod=false` node_modules. I added a `prod-deps` stage (`pnpm install --frozen-lockfile --prod`). The runtime now copies node_modules from there and the compiled vendor from `deps`. The vendor needs only `@earendil-works/pi-ai` plus `node:` modules; both are prod deps. ast-grep is a prod dep and is kept. | 129c164 |
| 14 | NOT A BUG | Snapshot artefact: `rules/osv-probe/{go.mod,package-lock.json,requirements.txt}` are tracked, and `COPY rules ./rules` ships them. The related docs drift I found ("`bumblebee refresh-osv`" is not a CLI subcommand; `src/cli.ts` has only status/login/review) is fixed in docs/scanners.md. | 79395ed (docs) |
| 15 | REAL | `startServer()` runs `mkdirSync(BB_DATA_DIR…)` as uid 10001 (src/server.ts:81-90), but `/data` was root-owned. The image now runs `mkdir -p /data && chown bumblebee` before `VOLUME`, so a fresh named volume inherits that ownership. docs/setup.md explains how to chown older volumes and bind mounts. | 129c164, 0d5a355 |
| 16 | DUPLICATE of 17 | | 0d5a355 |
| 17 | REAL (docs) | Compose file secrets are bind mounts that keep host ownership and mode. docs/setup.md now says to `chown 10001` and `chmod 0400` the two secret files. | 0d5a355 |
| 18 | REAL | Added a global `servers { timeouts { read_body 30s } }`. `caddy validate` passes (caddy:2.10-alpine). | a30fac8 |
| 19 | REAL (Caddy part fixed) | Added `request_body { max_size 25MB }` (GitHub's payload cap) on the webhook route. The app-side limit in `src/github/webhooks.ts:28` (`c.req.text()`) is out of scope. See "Needs another area". | a30fac8 |
| 20 | DUPLICATE of 21 | | a30fac8 |
| 21 | REAL | docker-compose.yml now pins `BB_PORT: "3000"` in `environment`, which overrides `env_file`. That matches Caddy's `bumblebee:3000`, the healthcheck, and `expose`. docs/setup.md says this too. | a30fac8 |
| 22 | REAL (docs) | `model` is parsed (src/config/repo-config.ts:40) but never read. src/review/checks.ts:128 always uses `tier: "check"`. The doc now says the field is accepted but unused. Wiring it up would be a src change; see below. | 0d5a355 |
| 23 | REAL | There are 13 `- id:` entries in rules/opengrep/bumblebee-blocking.yml. I also removed the claim that each rule has a positive + safe-variant fixture, because no fixture files exist in the repo. | 0d5a355 |
| 24 | NOT A BUG | Snapshot artefact: `spikes/durable-toy/run.ts` and the rest of `spikes/` are tracked. | |
| 25 | DUPLICATE of 24 | | |
| 26 | DUPLICATE of 7 | Snapshot artefact. | |
| 27 | DUPLICATE of 28 | | 79395ed |
| 28 | REAL | `bin` pointed at `src/cli.ts`, which has no shebang, so the installed command could not run. The package is `private` and every doc and the Dockerfile run `node src/cli.ts`. I removed the `bin` entry, because adding the shebang would mean editing src (out of scope). | 79395ed |
| 29 | DUPLICATE of 6 | Snapshot artefact. | |
| 30 | DUPLICATE of 6 | Snapshot artefact. | |

## Needs another area
- **src/github/webhooks.ts:28**: enforce a body-size limit in the app so ingress other than Caddy is covered too. For example, use Hono's `bodyLimit({ maxSize: 25 * 1024 * 1024 })` middleware on `POST /webhooks`, or check `content-length` and the streamed length before `c.req.text()`, and return 413.
- **src/review/checks.ts:128** (plus `src/models` tier mapping): honour `check.model`, for example `tier: check.model === "deep" ? "<deep tier>" : "check"`. Once that is done, revert the docs/checks.md note.
- **Tool/scanner uid separation (finding 11)**: in `src/scanners/*` exec and the agent tool I/O, run subprocesses as uid 10002 (`spawn(..., { uid: 10002, gid: 10002 })`, which needs CAP_SETUID/SETGID, or a small worker running as that uid). Make `/data/auth` mode 0700 owned by 10001, and give bbtool read access to mirrors and worktrees. This is a design-level change.
- **src/cli.ts**: if an installable `bumblebee` command is wanted, add `#!/usr/bin/env node` as line 1 and restore `"bin"`. Optionally add a `refresh-osv` subcommand that calls the existing admin method.
- **Pre-existing biome errors (not caused by this branch; no src files touched)**: `npx biome check src` reports 2 errors:
  - `src/atlas/structure.ts:141:70`: noAssignInExpressions.
  - `src/index/embed.ts:146:10`: useIterableCallbackReturn. Fix by changing it to `vectors.forEach((v, i) => { matrix.set(normalize(v!), i * EMBED_DIMS); });` or using a `for…of`.

## Checks
- `npx tsc --noEmit`: 0 errors.
- `npx biome check src`: 2 errors, both pre-existing and outside my scope (listed above). My changes add none.
- Caddyfile: `caddy validate` passed.
- Docker build: not run.

## Unsure
- The 30s `read_body` and 25MB cap values are my choice. GitHub caps payloads at 25 MB; 30s should be plenty for valid deliveries.
- Removing `bin` instead of adding a shebang is a judgement call forced by the scope limit.
- The prod-deps stage relies on `pnpm install --prod` honouring `allowBuilds` for `@ast-grep/cli`, which it does in the existing stage. Not verified with a real image build.
