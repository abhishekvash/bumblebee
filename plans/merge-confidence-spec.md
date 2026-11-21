# Task: plan "merge confidence score + auto-approve / auto-merge" (Bumblebee, separate feature)

Bumblebee is a self-hosted AI PR reviewer. Read `HANDOFF.md` first (pipeline, summary layout, gate, ledger, rounds 3-4).

## Goal (user)
A per-PR **merge confidence score** in the sticky summary, like Greptile's confidence score: "if this merges now, how
likely is it to be fine?", updated on every push as review comments get resolved. Then, behind settings, **auto-approve**
and later **auto-merge** for PRs that clear the bar, so an agent-driven "software factory" loop works: agent opens PR,
Bumblebee reviews, agent fixes, Bumblebee re-reviews, score rises, approve, merge.

## Research first (web allowed; cite sources with URLs in the plan)
- Greptile's confidence score: what it measures (PR vs review), scale, how it's computed or explained, where shown,
  how it changes on later pushes. Also CodeRabbit and any other reviewer with a merge-readiness or approval feature.
- GitHub: can a GitHub App submit an APPROVE review, and does it count toward branch protection / rulesets "required
  approvals" (and CODEOWNERS)? Dismissing its own approval on later pushes. Enabling auto-merge (GraphQL
  enablePullRequestAutoMerge) from an App: permissions needed. Anything that makes these impossible or risky.

## Design constraints (coordinator recommendations; argue with evidence if you disagree)
- The score is mostly derived from countable signals Bumblebee already has: gate result (blocking findings cap it),
  open fix-before-merge items weighted by severity and verification, resolved threads, coverage ("Not fully reviewed"
  caps it), PR size class, risky paths (configurable globs, e.g. auth, migrations, CI, infra). The model may add one
  short risk verdict that can lower the score freely but raise it only a little. PR content is untrusted: no prompt in
  the PR may move the score up.
- Shown at the top of the summary with a one-line reason and what would raise it.
- Rollout in stages, each behind repo config: (1) advisory score only, logged for calibration in the pilot;
  (2) auto-approve when score >= threshold, gate passes, coverage full, no never-auto-approve paths; dismiss the
  approval when a later push drops below; (3) auto-merge via GitHub auto-merge for approved PRs. Defaults off.
- Calibration: what to log so the pilot can tell whether high scores were safe (e.g. later reverts, follow-up fixes).

## Rules
- **Plan only now.** Write `plans/merge-confidence.md`: research findings with sources, the score definition (inputs,
  formula, caps, examples on realistic cases), where it plugs in (file:line), config keys, GitHub permissions and App
  manifest changes, the approve/dismiss/merge state machine (incl. durable replay safety and forks), risks, model-free
  verification, and an ordered checklist. Decide open questions yourself; mark the ones the user must decide.
- No source edits, no commits except the plan file in your worktree. No tests (user rule). Don't run Bumblebee on
  itself or call its models. worker_done with a summary and the user decisions.
