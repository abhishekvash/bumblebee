# Review: round-3 code fixes (`main..abhishekvash/r3-fixes`, 11 commits)

Reviewer: Opus, read-only. Line numbers are on the branch tip (`7887bbb`). I ran `tsc` and `biome` in a detached scratch
worktree. `tsc` is clean apart from the unbuilt `vendor/pi-claude-code/dist` import, which isn't on this branch.
`biome` is clean. I also ran throwaway checks: opengrep 2.0.0 (`.tools/`) on a rule fixture, and `node` on
`composeDesign` and `untrusted()`.

Counts: **1 high, 1 medium, 3 low.**

---

## High

### H1. B33: `reportedTurn` re-reports a replayed failure, which re-opens the provider's cooldown on every rerun. Design can livelock.
`src/agents/subagent.ts:265-293` (new), used at `src/checks/design/task.ts:421` and `src/durable/tasks/reply.ts:248`.

**Problem.** Design and reply submit with a fixed, idempotent `requestId` (`design:${headSha}:${i}`, `reply:${ask.id}`) on
a memoized conversation. pi-durable's `admitSubmission` hands back the existing submission for a known `requestId`
(`harness/submissions.js:173-180`). So a rerun gets the old settled result back without calling the model.
`reportedTurn` then calls `admission.report` on it again:
- an old `unanswered` 429 / usage-limit / billing / auth result is classified again. `report()` opens a **new** cooldown
  measured from *now*. `retryAfterHint` is relative to `now`, so a stale "try again in 2h" re-arms 2 hours.
- an old `done` turn adds the conversation's whole (cumulative) `usd` to the daily API budget again.

`runSubagent` was fixed for exactly this in 93b276b (failed rounds under write-once keys, "report it again and open a
fresh cooldown, forever"). The new helper brings the bug back in two call sites. Before this branch the two sites
never reported, so a replay was harmless.

**Trigger (livelock).** Take a big PR with more than `BB_DESIGN_PARALLEL` (3) design areas on `openai-codex`. Run 2 had
8 areas.
1. Area 0 comes back `unanswered` with a 429 / "usage limit". `reportedTurn` opens the cooldown. Area 0 returns an
   error (not memoized).
2. Area 3 is dequeued and enters `admission.with`. It throws `ProviderCooling` (a `RetryLater`). `designArea`
   rethrows it (`task.ts:444`), `settleAll` rethrows it, and `stage("design")` is not memoized. The review phase
   sleeps until the cooldown ends.
3. On the rerun, areas 1–2 are memoized. Area 0 resubmits the same `requestId`, gets the stale 429 back immediately,
   and `reportedTurn` opens a fresh cooldown. Area 3 then hits `ProviderCooling` again, and we are back at step 2.

The review never finishes until a new push supersedes it. Every cycle also puts `openai-codex` into a false cooldown
for every other PR (design, focused checks, OCR batches). Even with 3 or fewer areas, every review-phase rerun for
another reason re-arms the cooldown and re-counts usage. Other reasons include the hunter or verifier hitting
`RetryLater`, or OCR's quota wait (up to 6 × 30 min).

**Fix.** Report each request at most once, and stop replaying settled failures:
- In `reportedTurn`, take a durable key (the `requestId`). Skip reporting when
  `await runtime.memo(\`reported:${requestId}\`)` is set, and write that memo after reporting. A crash between the
  report and the memo double-reports once, which is acceptable.
- In design, give a failed area what `runSubagent` has: a write-once `design:conv:${i}:failed:${n}` round that is part
  of the `requestId` (and the conversation memo key). A rerun then makes a real new attempt instead of replaying the
  old failure forever. That replay part is pre-existing, but this branch is what made it harmful.

---

## Medium

### M1. B229: the receiver allowlist misses common `child_process` aliases, so a blocking security rule fails open.
`rules/opengrep/bumblebee-blocking.yml:52-62`.

**Problem.** `$CP` must now be one of a fixed set of names: `cp`, `childProcess`, `child_process`, `childProc`, `proc`,
`shell`, or `require("child_process")`. Before this branch any receiver matched. Any other import name is now a false
negative on a HIGH-confidence blocking rule.

**Trigger** (opengrep 2.0.0, fixture in a scratch dir):
- `import cpm from "node:child_process"; cpm.exec(\`ls ${d}\`)`: **no hit**.
- `import shelljs from "shelljs"; shelljs.exec(\`ls ${d}\`)`: **no hit**. The commit message says "(or shelljs)", but only
  the receiver name `shell` matches.
- The same goes for `child`, `childproc`, `nodeChildProcess` and so on.

The intended negatives (`/x/.exec`, `regex.exec`, `db.exec`) correctly don't fire.

**Fix** (tested). Keep the name regex as one branch. Add import-bound branches that tie `$CP` to the module rather than
to its spelling:
```yaml
- patterns:
    - pattern-either: [ <the four $CP.exec/execSync forms> ]
    - pattern-either:
        - patterns:
            - pattern-inside: |
                import * as $CP from "$M"
                ...
            - metavariable-regex: { metavariable: $M, regex: ^(node:)?child_process$|^shelljs$ }
        - patterns:
            - pattern-inside: |
                import $CP from "$M"
                ...
            - metavariable-regex: { metavariable: $M, regex: ^(node:)?child_process$|^shelljs$ }
        - patterns:
            - pattern-inside: |
                const $CP = require("$M")
                ...
            - metavariable-regex: { metavariable: $M, regex: ^(node:)?child_process$|^shelljs$ }
        - patterns:
            - pattern: $CP.$F(...)
            - metavariable-regex: { metavariable: $CP, regex: <today's name regex> }
```
On the same fixture this hits the `cpm.exec` and `shelljs.exec` lines and every case the branch already hits. It still
doesn't fire on `/x/.exec`, `regex.exec` or `db.exec`. The plan's `opengrep-rules.test.ts` was never added (see the
notes at the end). This rule is where a fixture test pays off most.

---

## Low

### L1. B65: a transient retry on the last attempt sleeps for nothing, and a transient failure never reaches the configured fallback provider.
`src/agents/subagent.ts:67-70, 212-215, 230-233`.

- `retrySame(provider, 3)` sleeps 8 s, then the `for` loop ends and returns `unavailable`. That is 8 s spent with no
  retry after it. Skip the sleep when `attempt === 3`.
- A transient error now always goes back to the same provider, for all 4 attempts. On the Opus chain
  (`claude-code` → `anthropic`), a `claude-code` that stays down with a transient-looking error (5xx, `network`,
  `timeout`) ends as `unavailable` after about 20 s. Before this branch the work moved to the API route. If skipping
  the paid fallback on transients is intended, fine: say so in the comment. Otherwise, retry the same provider once,
  then let `tried` exclude it.

### L2. B227: a closing tag with anything after the name still closes the block.
`src/agents/prompts.ts:41-43`.

`untrusted("x", "</untrusted foo=1>")` still contains two closing tags: `\s*>` requires the `>` right after the name.
The same goes for a dangling `</untrusted` with no `>`. The fix claims to cover "any spelling". A single rule covers
both directions and every suffix:
`text.replace(/<(?=\s*\/?\s*untrusted\b)/gi, "&lt;")`.

### L3. B101: report sections can be paired with the wrong structured finding.
`src/checks/design/report.ts:60-73`.

- When the counts match, pairing is purely by position, with no check that the heading names the finding's path. If
  the model's prose order differs from its `submit_design` order, a kept structured finding (ledger, `meta.area`) is
  shown with another finding's text.
- When the counts differ, the path-only fallback can swap two findings on the same file. Example: finding A is at
  L12 but its heading says L13, and finding B is at L10. A takes B's section, then B takes A's.

The output stays well-formed: whole sections, nothing over budget. Only the text/finding match is wrong.

Fix: for the positional pairing, keep it only when `heading.includes(f.path)`, otherwise fall through to heading
matching. For the path-only fallback, prefer the unused section whose `L<n>` is closest to `f.line`.

---

## Checked and fine
- **B13**: `serve()` returns an `http.Server`, and the `instanceof` guard is right. Node's 100 s keep-alive is longer
  than Caddy's explicit 60 s and cloudflared's 90 s, and `headersTimeout` (101 s) is still under the 300 s
  `requestTimeout`. The Caddyfile `transport http { keepalive 60s }` syntax is right.
- **B38**: trims and lowercases the value. Unset or empty means off. A junk value fails `loadConfig` through
  `ctx.addIssue` + `z.NEVER`. Only `server.ts:140` reads it.
- **B29**: the schema field is gone. The warning fires on a valid or a salvaged config but never turns AI off. The
  passthrough key is harmless.
- **B51**: the retry only runs when `r.status === "done"`. All three paths (better, worse, retry not done) count each
  attempt exactly once.
- **B71**: `commitMessages` uses `--no-merges` and is capped by count and characters. It fails to `""` and is loaded
  once per `hunt()`. The text goes in an `untrusted` block. The range is `deltaFrom..head`, so after B226 it never
  includes upstream commits.
- **B226**: `rev-list --merges` only runs when `isAncestor` holds, so the range always resolves. The full fallback keeps
  `revertedPaths` for the non-merge incremental case, and the audit's second trigger was rightly rejected.
- **B98**: `defaultSha = configSha` is `refs/bb/base/<default>` for stacked PRs and the fresh base tip otherwise.
  Old checkpoints fall back safely, and the forward-only guard is unchanged.
- **B101, budget and cap**: tested with `node`.
  - 8 areas × 3 findings keeps 7, each area's #1 first, with `omitted = 17`.
  - Over budget drops whole findings: 7 × 4 kB becomes 4 kept and 3 omitted.
  - A single 50 kB finding with a code fence is cut at a line, with the fence closed, under 20 k.
  - An all-clean report shows the preamble.
  - `markdown` being absent is handled by `review.ts:657`.
- **B143**: `source ?? "issue"` matches the router's default, and only review comments get `discussion_r`.
- **B171**: the regex matches `foo_pb2.py`, `_pb2_grpc.py` and `.pyi`. It doesn't match `foo.py` or `pb2.py`, and
  `.pb.go` still matches.
- **G4**:
  - `reviewedFindings` is used in both places that fed the consolidator and the ledger. `computeGate` still gets
    every scan.
  - No other `scans.flatMap(findings)` consumer is left, apart from `claimsFor`. That one only takes medium and above,
    and fallow emits only `low`.
  - `listOnlyText` comes after `overflow`, so `cap()` drops it first.
- **B231 / B232 docs**: they match `checks.ts:235` (deep → main, fast → check) and `cli.ts:53` (`refresh-osv`).
- `POLICY_VERSION` was bumped for the change to the blocking rule.

## Notes (not code defects)
- Plan step 0 (vitest) and every test it promised were dropped: `areas`, `env`, `prompts`, `report`, `policy` and
  `opengrep-rules`. No `package.json` or test file changed. The commit messages record manual checks only for B229.
  If tests are still wanted, the B229 fixture (M1) and `composeDesign` are the two that would pay off.
