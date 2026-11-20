# Bumblebee: handoff (2026-11-21)

Read this first when picking the work up again. Plan: `PLAN.md` (approved). Results: `eval/RESULTS.md` and `eval/results/`.
Ops: `docs/setup.md`, `docs/scanners.md`, `docs/checks.md`.

## State
- Everything is on `main`. There are no other branches or worktrees. Typecheck (`npx tsc --noEmit`) and lint
  (`npx biome check src`) are clean.
- Plan steps 1–19 are done except **step 13** (make the Bumblebee check required in branch protection). It waits on a
  GitHub App, a server, and a pilot showing good numbers.
- The sandbox repo `abhishekvash/bumblebee-sandbox` still exists. The Podman VM may still be running
  (`podman machine stop`).

## Pipeline: the funnel, which is the default (`pipeline: funnel`)
Stage 1, in parallel:
- scanners: betterleaks, osv and opengrep can block. ruff (security rules), fallow (complexity and duplication),
  hadolint and zizmor are advisory. actionlint is opt-in. General lint and type checking stay in the repo's own CI.
- native OCR review on Sol 6.2 high;
- per-repo focused checks;
- design review on Sol 6.2 high, one reviewer per area on big PRs;
- the Opus "hunter", an independent review, one per area on big PRs.

Stage 2: the Opus verifier. It checks claims in chunks of about 8. A finding can only be refuted by quoting code that
was actually read and is related to the finding. Severity is computed as reach × impact.

Stage 3: Opus consolidation. It merges duplicates, decides inline vs summary, and ranks. It cannot delete findings.
Confirmed high and critical findings, and focused-check findings, always go inline. `maxInline` is optional.

Blocking scanner findings bypass stages 2 and 3. Big PRs are split into review areas (import graph plus directories,
about 1500 logic lines each; generated and lock files are skipped). No diff is truncated silently. PRs with several
independent concerns get a nudge to stack. Stacked PRs read their config from the default branch.

## Models (`src/models/index.ts`)
- Opus 5.5 via the vendored pi-claude-code (Claude Code CLI): verifier (medium), hunter (high), consolidation, replies.
- Sol 6.2 high: OCR and design review.
- Routes for Sol:
  - ChatGPT login: OCR needs `session-id={ocr_session_key}` (Bumblebee sets `OCR_LLM_EXTRA_HEADERS`). Without it the
    ChatGPT route caches about 12% instead of about 89% (OCR issue #1845, unmerged PR #1944).
  - API key: `BB_OCR_HOME=<dir with an openai-responses OCR config>` plus `OPENAI_RESPONSES_API_KEY`, and
    `BB_DESIGN_PROVIDER=openai`. The API route defaults OCR to 2 groups at a time (1M TPM limit). Bumblebee honours
    OpenAI's "try again in Ns" on rate limits.
- Astra 6.2 was tested on PR #38: 7/9 known issues, same as Sol, but a different 7, at about $13. Not used by default.

## Eval highlights
- PR #38 (bare-minimum-theory): Sol 6.2 high finds 7/9 known issues. The funnel keeps 7/7 visible and 4 inline, with
  0 wrongly refuted, across 2 runs.
- monorepo #1759: 6/8 of the human reviewer's comments. #1775: the reviewer's P2, plus 2 issues fixed in later
  commits. Reports: `eval/results/demo-17{59,75}.md`.
- Self-review of the whole repo (`eval/results/self-review/`): about 545 raw findings. Six Opus fixers (one per area)
  validated and fixed them; their reports are `fix-*-report.md`. The cross-area hand-offs were then applied on main.
- A second self-review after the fixes was started but not finished. OCR hit the API TPM limit, now fixed in code.
  Rerun it:
  `node src/cli.ts review local/bumblebee#1 --dry-run --local <snapshot repo> --state <file.sqlite> --out <report.md>`.
  Build the snapshot repo with `main` = an empty commit and `refs/pull/1/head` = the repo minus eval/, spikes/,
  vendor/, plans/, rules/osv-probe/ and the lockfile.

## Open items
1. **Run scanners and OCR as the low-privilege `bbtool` user (approved, not built).** Use a uid/gid on spawn, or a
   small helper. Make `/data/auth` 0700 and owned by the app user. bbtool gets read-only access to mirrors and
   worktrees. This stops repo symlinks from reaching credentials.
2. **Shared head commit across two PRs (decision pending).** Proposal: detect another open PR at the same head with a
   different base, report the strictest result, and explain why in the summary.
3. Rerun the self-review (see above) to confirm the fixes and see what's left.
4. Lower-value leftovers from the fixer reports:
   - redact secrets in reviewer *inputs*;
   - persist rate-limit cooldowns across restarts;
   - router snapshot ordering fence;
   - fallow noise (complexity findings flood the summary list).
5. Then: create the GitHub App, deploy (4 vCPU / 8 GB / 80 GB), pilot advisory-only on 1–2 monorepo services for
   about 2 weeks, measure fixed vs dismissed comments, then step 13.

## Gotchas
- Dev tools read `~/.pi/agent/auth.json` in place (`BB_CREDENTIALS`). Never copy credentials.
- `.tools/` holds the macOS scanner binaries for local runs (`BB_TOOLS_DIR=$PWD/.tools`).
- The osv offline DB is not in the repo. A fresh dry run needs `refresh-osv`, or a DB under `BB_DATA_DIR/osv-db`.
- `vendor/pi-claude-code/dist` is gitignored. Build it with `pnpm build:vendor`, or Opus falls back to the API route.
- Orca workers running pi stop at "Dangerous Command Detected" on `rm -rf`. Tell them to keep scratch in /tmp
  without cleanup.
- Your ChatGPT Plus quota can't cover whole-repo reviews. Use the API key, or a Pro plan with the session-id fix.
