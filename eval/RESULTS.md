# Golden-set evaluation (M2, step 11)

## Method
- **Cases**: `eval/mine.ts` mines bug-introducing commits SZZ-style from local repos. For each fix commit (small, code-only), it git-blames the lines the fix deleted or changed; the commit that introduced most of them becomes the case, and those lines (in new-file coordinates) are the "known bug".
  - 40 cases: `profound-rep-monorepo` 22, `profound-backend` 10, `profound-ai-agent` 8.
- **Run**: `eval/run.ts` reviews each introducing commit as if it were a PR (`intro^..intro`), with exactly the server's AI path: OCR delegate plan, reviewer subagents, and the same tools and prompts. The deterministic scanners are not included here.
- **Score**:
  - HIT = any finding overlaps a known buggy line (±2) in the same file.
  - *onBuggyShare* = findings on known buggy lines ÷ all findings. This is a **lower bound** on precision: other findings can be real bugs that the later fix didn't touch.

## Results (2026-11-20, `openai-codex/gpt-6.1-sol`, thinking medium)

| run | cases | recall | findings/case | onBuggyShare | $/case (list) | p50 latency |
|---|---|---|---|---|---|---|
| baseline prompt (precision-first), full set | 40 | **0.15** | 0.75 | 0.23 | $0.078 | 31 s |
| baseline prompt, 20-case subset | 20 | 0.30 | 1.10 | 0.32 | $0.073 | 31 s |
| "hunt harder / medium-likelihood" prompt, same subset | 20 | 0.15 | 0.60 | 0.33 | $0.090 | 30 s |

Recall by repo (full set): rep-monorepo 4/22, backend 2/10, ai-agent 0/8.

## What it means
- **The precision-first prompt stays.** The recall-oriented variant lost 4 hits and gained 1, so the prompt change is reverted.
- **Recall is low on this set, and the set is harsh.**
  - Many "bugs" here are behaviour that was later changed. Product decisions don't show up in the introducing diff (e.g. "fixed country code", "Revert … to fix missing logos").
  - 22/40 cases got **zero findings**. On the 23 sampled findings that weren't on a known bug line, a hand check found several that are plausible real issues (calendar-day comparison, auth middleware scope, an empty-selection edge case). So treat onBuggyShare as a floor.
- **Cost is fine**: about $0.08 list-price per review (~96k tokens, mostly cached reads), around 30 s.

## Next levers (not done yet)
1. **Hand-label** the 40 cases into real-bug vs. behaviour-change, and re-score on real bugs only. That's the honest recall number.
2. **Deep tier at `thinkingLevel: high`** on the same subset (cost about 2×).
3. **Lead conversation** (M6) for whole-PR context: run the A/B on this subset.
4. A **second reviewer model** (claude-code) on misses only: an ensemble.

Re-run: `node eval/run.ts eval/cases/subset20.json --out eval/results/<name>.json`.

## M6: lead conversation A/B (same 20-case subset, codex deep)

| run | recall | findings/case | onBuggyShare | $/case | p50 latency |
|---|---|---|---|---|---|
| batch reviewers only | 0.30 | 1.10 | 0.32 | $0.073 | 31 s |
| + lead cross-file pass | **0.35** | 1.55 | 0.26 | $0.124 | 62 s |

Gained 1 hit (`profound-backend-7b2e7f46`) and lost none, for about +70% cost and 2× latency, adding 13 cross-file findings over 20 cases.
**Decision: keep it, opt-in per repo (`lead: true` in `.bumblebee/config.yml`), off by default.** It earns its cost on repos with lots of
cross-file coupling (backends), and isn't worth it by default. The lead is a projection of the ledger (rebuilt on force-push, base change,
provider switch, token budget, or going cold), so turning it on or off loses no state.
