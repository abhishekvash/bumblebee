# Scanners and blocking policy

Policy version: see `POLICY_VERSION` in `src/scanners/policy.ts` (printed in every Check Run).

| Scanner | Scope | Blocks when | Fails closed? |
|---|---|---|---|
| betterleaks 1.10.1 | the PR's commit range (`merge-base..head`), config + ignore file from **base**, inline `*:allow` ignored | any new secret | yes |
| osv-scanner 2.7.1 | manifests/lockfiles at merge-base and at head, **same DB snapshot**, diffed | new vuln with CVSS ≥ 7 (high/critical), or a known-malicious package (MAL-*); unknown severity is listed, not blocking | yes (DB missing or >48h old → `infra_unavailable`) |
| opengrep 2.0.0 | changed files at head **and** at merge-base; findings present at base are pre-existing (hidden, never block); `nosem` disabled | a NEW hit of a curated `bumblebee.blocking.*` rule at ERROR | yes |
| ast-grep (focused checks) | files matching the check's `paths` | check has `rule:`, `llm: false`, `blocking: true` | blocking checks: yes (missing or invalid rule, tool failure); advisory checks: the failure is listed |

The repo's `exclude` globs (`.bumblebee/config.yml`) remove paths from every scanner's scope except betterleaks, which
scans the whole commit range on purpose: a secret in excluded (vendored, reference) code is still a leaked secret.

Curated rules: `rules/opengrep/bumblebee-blocking.yml` (13 rules). Add a rule only with
near-zero false positives on our repos; anything noisier belongs in an advisory pack.

Operations:
- The osv offline DB refreshes twice a day via the reconciler (`/data/osv-db`, ~260 MB for npm/Go/PyPI). Manual refresh: `docker compose exec bumblebee node src/cli.ts refresh-osv` (calls the server's admin socket).
- Circuit breaker: 3 consecutive non-ok runs of a scanner open its circuit for 10 min. The gate still fails closed, but fast.
- Waivers: `@bumblebee waive <fp> <reason>` by a non-author with write access. Recorded in the ledger and shown in the summary.
