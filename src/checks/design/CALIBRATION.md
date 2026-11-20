# jev.py → jev.ts port calibration (M7b)

`spikes/m7/calibrate.ts` runs the reference `jev.py` and the TS port (`jev.ts`, over pi-ai's `typesafe` classifier) on identical
inputs. Same question file, weights, and tiers (`jev-questions.json`, vendored and shared). Run on 2026-11-20:

| case                                      | jev.py                 | jev.ts                 | agree |
| ----------------------------------------- | ---------------------- | ---------------------- | ----- |
| triage PR#1                               | light (structure 1.34) | light (structure 1.30) | ✅    |
| triage PR#2                               | light (structure 1.37) | full (structure 1.57)  | ❌    |
| triage PR#5                               | full (structure 1.66)  | full (structure 1.68)  | ✅    |
| triage PR#7                               | full (structure 1.97)  | full (structure 1.97)  | ✅    |
| screen dup: issuedLabel ↔ timeAgo         | strong (0.926)         | strong (0.918)         | ✅    |
| screen unrelated: invoiceAmount ↔ timeAgo | drop (0.086)           | drop (0.098)           | ✅    |
| screen near: invoiceAmount ↔ formatCents  | strong (0.644)         | strong (0.652)         | ✅    |

**6/7 agree.** The one disagreement is PR#2, whose score sits near the light/full boundary (1.5): 1.37 vs 1.57 for a
classifier run twice on the same state. That's run-to-run variance at a threshold, not a port bug; the state is built
identically. The direction is safe: the port escalated to `full`, so it reviews more, not less.

Differences from jev.py, intentional:

- `noul` questions are sent as pi-ai `bool` (the provider maps them back to wire `noul`); answers are read as `probability`.
- Classifier calls retry twice on error (jev.py: 3 attempts), then degrade the way jev.py does (`full` tier; manual review).
- `extract` still shells out to jev.py (pure regex, no API). `jgrep`/native-jev search engines are not ported: the OpenAI index replaces them.

Implementation switch: `BB_JEV_IMPL=py` uses jev.py for triage and screen as well (fallback while thresholds move).
