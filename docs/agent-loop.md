# Headless Closed-Loop Agent Review (`bumblebee review --agent`)

Bumblebee's `--agent` mode provides a clean, deterministic closed loop for coding agents (Claude Code, Codex, Antigravity, etc.) to review their own changes, fix actionable findings, and re-verify until clean—sharing local history and triage decisions with the interactive TUI.

## Quick Usage

```sh
# Standard closed-loop review (automatically includes staged, unstaged & guarded untracked changes)
bumblebee review --agent

# Fast inner iteration (skips holistic Design Review; keeps precision, hunt, verify & scanners)
bumblebee review --agent --no-design

# Review only uncommitted working-tree edits against HEAD
bumblebee review --agent --only-uncommitted

# Deterministic security scanners & ast-grep checks only (fast, free)
bumblebee review --agent --no-ai
```

## Flags

| Flag | Default | Description |
|---|---|---|
| `--agent` | off | Enable headless closed-loop agent mode (fix-spec Markdown, `BUMBLEBEE_RESULT` trailer, loop exit codes, quiet stderr heartbeat). |
| `--working-tree` | default in `--agent` | Review branch + working tree (`base..WIP`) via zero-mutation bare-mirror snapshot. |
| `--only-uncommitted` | off | Review uncommitted changes only (`HEAD..WIP`), reading policy from the default base branch. |
| `--committed` | default without `--agent` | Review committed commits only (`base..head`). |
| `--min-severity <level>` | `medium` | Minimum non-blocking severity (`critical\|high\|medium\|low`). Blocking findings are **always** included. |
| `--no-design` | off | Skip the holistic Design Review stage during fast inner fix iterations. |
| `--include-design` | off in `--agent` | Append the Design Review markdown to the fix-spec output. |
| `--no-untracked` | off | Exclude untracked working-tree files from the WIP snapshot. |
| `--no-history` | off | Do not persist the completed report to `~/.local/share/bumblebee/local-history/`. |
| `--wait` | off | Wait through rate-limit cooldowns instead of exiting with code `3`. |
| `--force` | off | Run AI review even above the size ceiling (`BB_MAX_UNITS`). |
| `--out <file>` | `<exports>/<repo>-<ref>-<sha>.md` | Override where the full fix-spec Markdown is written. |

## Exit Code Contract (`--agent`)

| Exit | Meaning | Agent Action |
|---|---|---|
| `0` | Clean: merge gate passed, AI completed (when requested), and 0 actionable findings remain (or 0 changed files / repo disabled). | **Stop — done.** |
| `1` | Actionable findings listed (blocking findings + findings ≥ `--min-severity`, excluding items previously dropped in TUI triage). | **Fix listed issues and re-run.** |
| `2` | Cannot review: setup error, incomplete security scanner (`betterleaks`/`opengrep`/`osv`) with 0 code findings, AI refused (`tooLarge`) or AI failed, already running, or internal error. | **Stop immediately and report to the user.** Never bypass with `--no-ai`. |
| `3` | Rate-limited (`unavailable`). Stderr prints the retry timestamp. | **Stop and tell the user** (or retry after that time / pass `--wait`). |
| `130` | Cancelled (`SIGINT`/`SIGTERM`/`SIGHUP`). Finished stages are checkpointed for resume while the working tree stays unchanged. | **Stop.** |

Every `--agent` run ends stdout with one machine-readable JSON trailer line:

```text
BUMBLEBEE_RESULT {"exit":1,"findings":3,"blocking":0,"reviewId":"1797004513564-a1b2c3d-9f01","specPath":"/Users/.../.local/share/bumblebee/exports/repo-feat-a1b2c3d.md"}
```

## Agent skill

[`skills/bumblebee-review/SKILL.md`](../skills/bumblebee-review/SKILL.md) teaches an agent this contract: scopes, exit codes, how to report findings and a bounded fix loop. `bumblebee setup` links it into `~/.claude/skills` (Claude Code) and `~/.agents/skills` (Codex), so "run bumblebee review" works in any repository. For another agent, point it at that file.
