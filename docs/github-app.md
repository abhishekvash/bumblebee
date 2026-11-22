# GitHub App setup

Create one GitHub App for your organization (or personal account) so Bumblebee authenticates with short-lived installation tokens rather than a personal access token.

## 1. Create the App

In GitHub → **Settings** → **Developer settings** → **GitHub Apps** → **New GitHub App**:

- **GitHub App name**: e.g. `Bumblebee` (or `<org>-bumblebee` if the global name is taken). Note the App's **slug** — the bot login will be `<slug>[bot]`, which you'll set as `BB_BOT_LOGIN` in `.env`.
- **Homepage URL**: your internal docs or repository URL.
- **Where can this GitHub App be installed?**: select **Only on this account** (recommended so outside accounts can't install your self-hosted instance).
- **Webhook**:
  - **Active**: checked.
  - **Webhook URL**: `https://<your-webhook-host>/webhooks` (the Cloudflare Tunnel or Caddy public URL).
  - **Webhook secret**: generate a strong random secret (e.g. `openssl rand -hex 32`) and save it to `secrets/github-webhook-secret.txt`.

## 2. Permissions

Under **Repository permissions**:

| Permission | Access | Why |
|---|---|---|
| **Contents** | Read & write | Read repo code/config; push commits to `bumblebee/learnings` for rolling team learnings PRs |
| **Pull requests** | Read & write | Read PR metadata/diffs; post inline reviews, resolve fixed threads, update bounded PR description block |
| **Checks** | Read & write | Create and update the `Bumblebee` and `Bumblebee (draft)` Check Runs |
| **Issues** | Read & write | Post/update the sticky summary comment, reply to `@bumblebee` commands, add reactions |
| **Metadata** | Read-only | Required by GitHub for repository discovery |

Leave all Organization and Account permissions at **No access**.

## 3. Subscribe to events

Check these webhook events:
- `pull_request`
- `issue_comment`
- `pull_request_review_comment`
- `check_run`
- `push` (used when Atlas is enabled; harmlessly ignored when `BB_ATLAS_ENABLED=0`)
- `installation`
- `installation_repositories`

> **Note:** `installation` and `installation_repositories` deliveries are currently ignored by `src/github/events.ts`; newly added repositories are picked up automatically by the 15-minute reconciler (or immediately via `node src/cli.ts reconcile`).

> **Merge queues:** Bumblebee does not currently handle `merge_group` webhooks. Do not mark the `Bumblebee` check as required on a branch that uses GitHub Merge Queues.

## 4. Download credentials

1. On the App's **General** page, copy the numeric **App ID** into `GITHUB_APP_ID` in `.env`.
2. Scroll to **Private keys** → **Generate a private key**. Move the downloaded `.pem` file to `secrets/github-app.private-key.pem`.
3. Restrict secret permissions so only the container server user (uid `10001`) can read them:
   ```sh
   # Docker or rootful Podman:
   sudo chown 10001 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   sudo chmod 0400 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   # Rootless Podman (maps container uid 10001 to a host subuid):
   # podman unshare chown 10001 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   # chmod 0400 secrets/github-app.private-key.pem secrets/github-webhook-secret.txt
   ```
4. Set `BB_BOT_LOGIN=<your-app-slug>[bot]` and `BB_COMMAND=@bumblebee` (or your preferred mention) in `.env`.

## 5. Install on pilot repositories

1. In the App settings, open **Install App** and select **Only select repositories**, choosing 1–2 pilot repos first.
   > **Open-PR backlog warning:** Once Bumblebee is unpaused (`BB_PAUSED=0`), its 15-minute reconciler (and manual `node src/cli.ts reconcile`) routes every unseen open non-draft PR as `opened` with no age filter, queuing a full AI review (~$10 / ~36 min per PR). Pick pilot repos with few open PRs, or close/convert stale PRs to draft before installing.
2. **Restrict write access to `bumblebee/*` branches (recommended):**
   Because the App has `Contents: Read & write` (for the rolling `bumblebee/learnings` PR):
   - Keep your **default/protected branch rulesets** with **no bypass** for the Bumblebee App.
   - Add a branch ruleset targeting `~ALL` with **Exclude by pattern** `bumblebee/**`, enable **Restrict creations / Restrict updates / Restrict deletions**, and add your human roles/teams (but **not** the Bumblebee App) to the bypass list. That lets Bumblebee push only to `bumblebee/*`.
3. Verify delivery: open **Advanced** → **Recent Deliveries** on the GitHub App settings page and confirm events return HTTP `200` or `202` after the container is running.

## 6. Graduate to required check (after pilot)

After ~1–2 weeks of advisory-only reviews (tuning `.bumblebee/config.yml`, `.bumblebee/review.md`, and `.bumblebee/checks/*.md`), add **`Bumblebee`** (not `Bumblebee (draft)`) as a required status check in branch protection rules (excluding branches with GitHub Merge Queues).
