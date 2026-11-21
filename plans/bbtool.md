# Run scanners, OCR and tool I/O as `bbtool`

## Goal
Everything that reads untrusted PR content runs as the low-privilege `bbtool` user (uid 10002): scanners, OCR,
ast-grep, ripgrep and `git ls-files` in the agent tools, and `jev.py`. `bbtool` can read checkouts but cannot read
`/data/auth`, the SQLite DB, the GitHub App key, or the Claude/Codex logins. The server keeps running as `bumblebee`
(uid 10001). The Claude Code CLI stays as the server user, since it runs with `--tools ""` and never reads files.

Today the image creates `bbtool` but never uses it.

## How the switch happens
Node can only start a child under another uid if it runs as root, and I don't want the server running as root.
- **Chosen: a tiny setuid helper, `bb-runas`** (about 100 lines of C, compiled in the Dockerfile).
  - It's installed `root:bumblebee` with mode `4750`, so only the server user can run it, and it also refuses any
    other caller uid.
  - It switches to `bbtool`'s uid and gid with no extra groups, then starts the tool in its own process group, with
    umask `007` and a "die with parent" signal.
  - It stays as a small supervisor without root. Timeouts and cancellation still stop the tool, and exit codes and
    signals pass straight through.
- **Alternative:** `sudo -u bbtool` with a NOPASSWD rule. It's standard, but it adds sudo to the image and needs
  careful `env_keep` and no-tty settings. I'd rather ship the helper; say if you prefer sudo.

## Code changes
1. **`src/scanners/types.ts` `exec()`, the single choke point for scanners, OCR and ast-grep.**
   - When `BB_TOOL_RUNAS` is set, it runs `bb-runas <cmd> <args…>`.
   - It sets `HOME` to bbtool's home, `GIT_OPTIONAL_LOCKS=0`, and `safe.directory=*` (through `GIT_CONFIG_*`), so
     git as bbtool accepts repos owned by `bumblebee`.
   - Exit 127 from the helper ("exec failed") maps back to an `ENOENT:` spawn error, so the scanner circuit breaker
     still treats it as an infrastructure failure.
2. **`src/agents/tools.ts`** (`rg`, `git ls-files`) **and `src/checks/design/task.ts`** (`rg`, `python3 jev.py`) use
   the same wrapper. `read_file` stays in-process: it's realpath-contained, and symlinks are already stored as text
   in checkouts.
3. **OCR home:** `BB_OCR_HOME` defaults to `/data/ocr-home` in the container. It's owned by the `bbtool` group and
   holds only OCR's own config, login and sessions. `ocr session list` also runs as bbtool.
4. **Permissions, set by the server at startup and on every directory it creates:**
   - The server runs with umask `027`. `bumblebee` is also a member of the `bbtool` group.
   - `/data`: `0710`, group `bbtool`. bbtool can pass through it but not list it.
   - `auth/`, `run/` and the DB: `0700` / `0600`, server only.
   - `index/` and `atlas/`: `0700`, server only.
   - `mirrors/` and `worktrees/`: `2750`, group `bbtool`, so bbtool can only read them.
   - Scratch folders (`*.scratch/*`, `*.design-*`), `osv-db/`, `jev-cache/` and `ocr-home/`: `2770`, so bbtool can
     write there and the server can still read and delete.
   - A small `toolDir(path)` helper does the mkdir and chmod, so no call site gets it wrong.
5. **A startup self-check, which refuses to start if it fails.** When `BB_TOOL_RUNAS` is set, the server checks that:
   - `bb-runas id -u` prints `10002`;
   - `bb-runas test -r <credentials>` fails;
   - `bb-runas test -r <GitHub key file>` fails.
6. **Dev and macOS:** `BB_TOOL_RUNAS` unset means today's behaviour, so dry runs and evals on your laptop don't
   change.

## Dockerfile, compose and docs
- A `runas` build stage compiles `deploy/bb-runas.c` with gcc. The runtime image installs it as
  `root:bumblebee 4750`.
- In the runtime image:
  - `bbtool`'s primary group is `bbtool` (10002), and `bumblebee` is added to that group.
  - `ENV BB_TOOL_RUNAS=/usr/local/bin/bb-runas BB_OCR_HOME=/data/ocr-home`.
  - The stale comment ("nothing switches to it yet") is updated.
- **Compose:** a note not to add `no-new-privileges`, which would disable the setuid helper. The self-check would
  catch it.
- **`docs/setup.md`:**
  - OCR's ChatGPT login: `docker compose exec -u bbtool -e HOME=/data/ocr-home bumblebee ocr auth login`. For the
    API route: an `openai-responses` config in `/data/ocr-home` plus `OPENAI_RESPONSES_API_KEY`.
  - A one-time permissions fix for a `/data` volume created by an older image.
  - Note that bbtool necessarily sees the OpenAI API key when OCR uses the API route.

## Verification
I'll build the image with Podman (the VM is already running) and test inside the container:
- the self-check passes. With the helper's setuid bit removed, the server refuses to start.
- as bbtool, reading `/data/auth/*` fails, and reading a worktree and a mirror works.
- a `--no-ai` dry run on a small local repo with a planted secret, a vulnerable lockfile and a Dockerfile:
  - betterleaks, osv, opengrep, ruff, hadolint and fallow all complete `ok`, and the planted problems are found;
  - `ps` during the scan shows them running as bbtool.
- `ocr delegate preview` and `ocr session list` work as bbtool. These don't call the model, so no login is needed.
- Cancelling: killing a review mid-scan leaves no orphaned scanner processes.
- On macOS, `npx tsc --noEmit` and `npx biome check src` pass, and a laptop dry run behaves as before.

## Sequencing
The self-review rerun is going right now from this checkout, and it loads some modules lazily. So I'll build this in
a separate worktree (`bbtool` branch), then merge into `main` after the review finishes, and update `HANDOFF.md`.
That also covers removing the dropped shared-commit item.

## Out of scope
- Network isolation for tools: scanners run offline, but OCR needs the network. A per-tool network sandbox
  (bubblewrap or nsjail) would be a later step.
- Redacting secrets in reviewer inputs (a separate leftover item).
