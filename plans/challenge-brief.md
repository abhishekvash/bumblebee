# Task: independently challenge the Bumblebee plan

You are a senior reviewer. Read `/Users/abhishekvash/Projects/Personal/bumblebee/PLAN.md` in full. It is a plan for a self-hosted GitHub PR review bot built on `@earendil-works/pi-durable` 1.5.x. The folder is otherwise empty; nothing has been built.

Your job is to **consult on and challenge** the plan, not to praise it. You may read the web and local files. **Do NOT edit PLAN.md or any other file**, and do not create code. Your only output is the report below, delivered via `worker_done`.

Useful references (verify claims against these where you can):
- pi-durable README: https://raw.githubusercontent.com/earendil-works/pi/main/packages/durable/README.md
- pi-claude-code: `~/.pi/agent/git/github.com/earendil-works/pi-claude-code` (README.md, ARCHITECTURE.md, src/provider.ts)
- OCR delegation mode: https://github.com/alibaba/open-code-review (docs under pages/src/content/docs/en/, especially integrations/delegate.md)
- The design-review skill being ported: `~/.agents/skills/design-review/` (SKILL.md, references/, scripts/jev.py) and `~/.claude/agents/design-reviewer.md`
- pi-ai installed at `~/.bun/install/global/node_modules/@earendil-works/pi-ai/dist` (providers, the `typesafe` classifier provider, the CredentialStore interface)

Fixed user decisions. Challenge them only if you see a concrete, serious problem, and say so explicitly:
- single VM docker-compose, <50 repos, plain host worktrees (internal repos are trusted);
- Codex subscription as the primary model, Claude via pi-claude-code (`claude -p`), API keys as the fallback;
- per-repo `.bumblebee/` checks, learnings written to the repo through a rolling PR, the atlas kept only in Bumblebee storage;
- deterministic high-severity findings block, AI findings never block, security scanners fail closed;
- 4 parallel reviews (configurable), no comment cap, AI minSeverity medium;
- a long-lived lead conversation per PR;
- design-review ported to TS as a built-in check.

## Focus areas (go deep; cite PLAN.md sections and external evidence)
1. **Correctness of pi-durable usage**: signals, child tasks, owned conversations, forking, `requestId` idempotency, queues as docs, one process owning SQLite. Anything the plan assumes that the API doesn't support, or does differently?
2. **The long-lived lead conversation per PR**: context growth, compaction, prompt-cache realities, cost; failure modes on force-push/rebase; whether it really improves recall.
3. **Subscription and ToS risk**: Codex OAuth in a server bot shared by a team; `claude -p` via pi-claude-code in a shared server context (Anthropic consumer vs commercial terms, Team plan). Rate limits at 4 parallel reviews.
4. **GitHub integration details**: review comment line mapping, multi-line comments, grouped comments, auto-resolve via GraphQL, sticky summary, Check Run gating, permissions (Contents RW for learnings), webhook ordering and races (synchronize during review), fork PRs.
5. **Scanner lineup**: missing or redundant tools, fail-closed noise, DB update and network needs, the license of each tool (Opengrep, Semgrep rules, hadolint GPL, betterleaks, etc.).
6. **Atlas + index + design check**: is this over-scoped for v1? Hallucination and staleness risk, ck index cost, and how sound the Jev port is.
7. **Sequencing / MVP cut**: what should v1 actually ship, and what to defer? Give an ordered milestone list.
8. **Anything missing**: observability, cost tracking, secrets handling, backups, upgrades of experimental deps, prompt-injection surface, evaluation and quality metrics.

## Report format (markdown, delivered via `worker_done`)
- `## Verdict`: 3–5 sentences.
- `## Critical issues`: each with what, why, evidence (link or file:line), and a concrete fix to the plan.
- `## Significant concerns`: same shape.
- `## Disagreements with fixed decisions`: only if serious.
- `## Suggested MVP cut and milestones`
- `## Missing pieces`
- `## Things the plan got right`: at most 3 bullets.

Be specific and terse. No generic advice. Mark any claim you could not verify as **unverified**.
