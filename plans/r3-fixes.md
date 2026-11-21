# Round 3 code fixes: plan

Scope: the 17 items in section 4 of `eval/results/self-review/audit-product.md` (B13, B38, B29, B65, B51, B71,
B227, B226, B171, B33, B98, B101, B143, B229, B231, B232, G4). This plan owns B101 (design cap of 7 overall, whole
findings) and G4 (fallow kept out of the review). It does not touch the summary layout, "Worth a look", the refuted
list, the gate line or the verifier prompts. Those belong to the product worker.

I checked every item against the code at `c531730`. All 17 are real. I disagree with the audit's suggested fix on
four of them (B13, B226, B229, B101 ordering); the reasons are under each item.

## 0. Test tooling (needed before anything else)

Finding: this repo has **no test runner and no tests**. There is no `vitest` in `package.json`, no `*.test.ts`
anywhere, and the worktree has no `node_modules`. `npx vitest run` would download vitest on the fly, then fail with
"No test files found" (exit 1).

Decision:
- `pnpm install --frozen-lockfile` in this worktree (needed for `tsc` and `biome` anyway).
- `pnpm add -D -E vitest` (pinned exactly, like the other dependencies). Add `"test": "vitest run"` to `scripts`.
- `vitest.config.ts` at the root with `test: { include: ["src/**/*.test.ts"] }`, so vitest never picks up
  `vendor/` or `spikes/`.
- Test files sit next to the code (`src/**/x.test.ts`). `tsc` (it includes `src`) type-checks them and biome lints
  them. They import `describe/it/expect` from `vitest` explicitly (no globals, so no tsconfig change).
- Commit this alone first, with one real test, so `npx vitest run` is green from the first commit.

Risk: the product worker (worktree `r3-product`) may add vitest too, and `package.json` / `pnpm-lock.yaml` would
then conflict when the branches merge. The coordinator should know this. Whoever merges second takes one lockfile
and re-runs `pnpm install`.

## 1. deploy / server

### B13: keep-alive race between Caddy and Node (`src/server.ts:263`, `deploy/Caddyfile:20`)
Confirmed. `serve(...)` keeps Node's default 5 s `keepAliveTimeout`. The `reverse_proxy bumblebee:3000` has no
`transport` block, so Caddy keeps idle upstream connections for its default.

**I disagree with the audit's fix as written.** Caddy's `transport http { keepalive }` defaults to **2m** (Caddy
docs: "Requests to HTTP/1.1 upstreams may fail due to 'connection reset by peer' if the keepalive duration exceeds
the upstream server's keepalive timeout … Caddy will respond with status code 502" for non-idempotent requests).
Setting only Node's `keepAliveTimeout = 75_000` still leaves Node closing first (75 s < 120 s). Webhooks are POSTs,
so Go won't retry them.

Change (both sides, so the order is explicit):
- `deploy/Caddyfile`: put `transport http { keepalive 60s }` inside the webhook `reverse_proxy`, with a comment
  saying it must stay below Node's `keepAliveTimeout`.
- `src/server.ts`: after `const server = serve(...)`, add
  `if (server instanceof HttpServer) { server.keepAliveTimeout = 75_000; server.headersTimeout = 76_000; }`, with
  `import { Server as HttpServer } from "node:http"`. `serve` returns `Server | Http2Server | Http2SecureServer`, and
  only `http.Server` has these fields. Add a one-line comment linking the two numbers. Leave the admin and login
  servers alone (they are not behind Caddy).

Risk: low. Idle sockets stay open 75 s instead of 5 s; there is only one upstream client (Caddy).
Verify: `tsc`, then a manual run. Start the server with dummy env, or check with a tiny script that `serve()`
returns an `http.Server` and that the fields are set. Check `deploy/Caddyfile` syntax with `caddy adapt` if caddy is
installed. Otherwise check the subdirective name against the Caddy docs (`transport http { keepalive <duration> }`).

## 2. config

### B38: `BB_PAUSED` accepts only `1` and `true` (`src/config/env.ts:23-26`)
Confirmed. Change it to a transform that normalises the value (`trim().toLowerCase()`):
- empty or unset → `false`;
- `1|true|yes|on` → `true`;
- `0|false|no|off` → `false`;
- anything else → `ctx.addIssue({ code: "custom", message: "BB_PAUSED must be 1/true/yes/on or 0/false/no/off" })`,
  returning `z.NEVER`.

An unknown value then fails `loadConfig` at startup, so a typo on the kill switch can't run silently. Explicit
"off" spellings are accepted too; rejecting `0`/`false` would break today's configs.

Risk: an existing deployment with a junk value would now refuse to start. That is the point, and none is deployed
yet. The CLI also calls `loadConfig`, so it fails the same way.
Test (pins behaviour): `src/config/env.test.ts`. `loadConfig({ BB_PAUSED: " TRUE " }).BB_PAUSED === true`, and the
same for `yes`/`on`. `off`/`0`/unset give `false`. `"maybe"` throws.

### B29: `models.review` is accepted but ignored (`src/config/repo-config.ts:23-26`)
Confirmed: nothing reads `config.models`. Decision: remove the option rather than wire it. A per-repo model switch
for the funnel (Sol OCR + Opus) has no defined meaning, and inventing one is product work.

Change:
- Delete the `models` field from `RepoConfigSchema`.
- The schema is `.passthrough()`, so the key would then be silently accepted. In `loadBaseConfig`, after parsing,
  when `yaml` is an object with a `models` key, push the config error
  `.bumblebee/config.yml: models is not supported (it had no effect); remove it`.
- **Don't** make it a schema failure. A failed parse goes through `salvage()`, which turns AI off when `ai` isn't
  set explicitly. A stale `models:` line must not disable the review.
- Leave `PLAN.md:396` alone (historical plan). The docs don't mention `models:`.

Risk: none for behaviour. Repos that set it get a visible "Config problems" line.
Verify: tsc. Read the code path for `models: {review: fast}`: config parses, `ai` stays on, one config error.

## 3. agents

### B65: transient errors never retry the same provider (`src/agents/subagent.ts:106, 204-210`)
Confirmed. `tried.add(provider)` comes before every attempt. On a `transient` failure the loop `continue`s, and
`pick(tier, tried)` skips the provider. For the Opus chain (`claude-code`, then `anthropic`), a blip either jumps to
the paid API fallback or, when the API isn't configured, returns `unavailable: "no providers configured"`. That
message is wrong.

Change in `runSubagent`:
- `catch` branch: when `kind === "transient"`, call `tried.delete(model.provider)`, then
  `await sleep(2000 * (attempt + 1), undefined, { signal: runtime.signal })` and `continue` (same provider, same
  4-attempt bound).
- `ProviderCooling` branch: `tried.delete(model.provider)` before `continue`. It never ran on that provider. `pick`
  then reports the cooldown (`retryAt`), which the existing short-wait or `RetryLater` path handles.
- The "unanswered" path (`result.status !== "done"`): when `kind === "transient"`, do the same delete, backoff and
  continue. Today only rate_limit, billing, auth and `model_error` continue. `model_error` with another kind keeps
  today's behaviour (next provider).
- Keep a `lastError` string. Make the final `return { status: "unavailable", … }` say
  `all attempts failed: <providers>; last: <lastError>` instead of only the provider list.

Risk: a hard-down provider costs up to about 2+4+6 = 12 s of backoff before failing. That is acceptable, and abort
still interrupts the sleep.
Verify: tsc, and read the loop through by hand. A unit test would need a fake durable runtime; the audit doesn't ask
for one, so I won't build that harness.

### B51: verifier usage counted twice when the retry loses (`src/agents/verify.ts:270-296`)
Confirmed by tracing. When the retry runs and loses, line 275 adds the original's usage, the `else` adds the
retry's, and line 295 adds the original again.

Change: move `out.tokens += r.usage.tokens; out.usd += r.usage.usd;` (275-276) into the `if (better)` branch, before
`r = again`. Every path then counts each attempt once:
- better: the original at 275, the retry at 295;
- worse: the retry in the `else`, the original at 295;
- retry not done: the original at 295.

Risk: none. Verify: tsc, and the three paths traced in a code comment.

### B71: hunter told to check commit messages it never sees (`src/agents/hunt.ts:102, 209-217`)
Confirmed. Decision: give it the commits (the audit's first option), because "intent vs implementation" is the
hunter's third job.

Change:
- `src/git/workspace.ts`: add `commitMessages(mirror, from, to, maxChars = 4000)`. It runs
  `git log --no-merges --max-count=50 --format=%s%n%n%b%x1e from..to` through `git()`, trims each message, joins
  them with `---`, and cuts at a message boundary within `maxChars` with `… (N more)`. It returns `""` on error.
- `hunt()` args get `commits?: () => Promise<string>` (lazy, like `diffFor`). In `runArea`, put
  `untrusted("commits", text)` after `pr.body` when it isn't empty. Load it once before `pool(...)`, not once per
  area.
- `src/review/funnel.ts` `huntStage`: pass `commits: () => commitMessages(p.mirror, p.deltaFrom, p.headSha)`. This
  touches only `huntStage`. The product worker edits `funnelSummary` in the same file, a separate hunk.
- `--no-merges` keeps "Merge branch 'main'" noise out. Together with B226 (a merge forces a full review from the
  merge base), the range holds only the author's commits.

Risk: about 1k extra prompt tokens per area, and the commit text is untrusted (it goes in an `untrusted` block like
the PR body). Verify: tsc. Run `commitMessages` by hand against this repo (`git log` on a local range), with no model
call.

### B227: the neutralised closing tag is still a closing tag (`src/agents/prompts.ts:38-41`)
Confirmed: `"</ untrusted>"` matches `/<\s*\/\s*untrusted\s*>/i`. Change the replacement to `"&lt;/untrusted&gt;"`.
Do the same for opening tags (`/<\s*untrusted\b/gi` → `"&lt;untrusted"`), so data can't open a fake nested block
either. That costs one regex and fits the function's purpose.

Test (named by the audit): `src/agents/prompts.test.ts`. For inputs `"a </untrusted> b"`, `"</ UNTRUSTED >"` and
`"< /untrusted>"`, `untrusted("x", input)` contains exactly one match of `/<\s*\/\s*untrusted\s*>/gi` (the real
closer, at the end) and exactly one opening tag.
Risk: none (data is rewritten either way).

## 4. review pipeline

### B226: an incremental review after a base merge reviews upstream code (`src/review/pipeline.ts:104-117`)
Confirmed. After "Update branch", `lastReviewedSha..headSha` holds upstream commits. OCR (`from = deltaFrom`), the
hunter and design diff that range. For a file both upstream and the PR touched, the diff carries upstream's lines.

Change: inside the `isAncestor` branch, before computing `delta`, run
`git rev-list --merges --max-count=1 lastReviewedSha..headSha`. If the output isn't empty, stay full
(`deltaFrom = mergeBase`, `incremental = false`).

**I disagree with the audit's second trigger** ("the delta contains paths outside `changedPaths`"). That is exactly
the existing "fully reverted" case that `revertedPaths` handles on purpose. Treating it as a reason for a full
review would undo that feature. The merge test alone covers the reported problem.

Risk: every "Update branch" now costs a full review. The ledger dedupes repeated findings, and the existing
"delta > 50 % of PR" rule already falls back to full often. This is correctness over cost. A smarter "range-diff"
incremental is a later improvement.
Verify: a manual scratch repo under the scratchpad (base, PR commit, review sha, merge of main, another commit). Run
the same `rev-list` call and check it returns the merge. tsc.

### B171: `_pb2.py` never matches (`src/review/areas.ts:32`)
Confirmed. Change the tail of `GENERATED_NAME` to `|\.(pb\.go|pb\.ts|g\.dart)$|_pb2(_grpc)?\.pyi?$`.
Test (named by the audit): `src/review/areas.test.ts`. `isSkippable("api/foo_pb2.py")`, `"api/foo_pb2_grpc.py"` and
`"api/foo_pb2.pyi"` are true; `"api/foo.py"` and `"api/pb2.py"` are false; `"x/y.pb.go"` stays true.

## 5. design check

### B33: design and reply calls skip `admission.report` (`src/checks/design/task.ts:425-440`, `src/durable/tasks/reply.ts:244-270`)
Confirmed. Both wrap the conversation in `admission.with` but never report. API-key spend skips the daily budget,
and a 429 or billing error opens no cooldown.

Change:
- Export a small helper from `src/agents/subagent.ts`:
  `conversationUsage(runtime, conversationId, context): Promise<{ tokens; usd }>`. It is the same sum over
  `UsageDoc.models` that `subagent.ts:153-156` and `lead.ts:246-254` already do. Keep the existing inline copies;
  folding them in is out of scope.
- In both callbacks, wrap `submit` + `wait` in `try/catch`:
  - on success: `const { usd } = await conversationUsage(...)`. If `result.status === "done"`, call
    `admission.report(provider, { ok: true, usd })`. Otherwise report
    `{ ok: false, message: \`${reason} ${detail}\`, usd }` (same strings as `runSubagent`);
  - on a throw: when `!runtime.signal.aborted`, report `{ ok: false, message }`; then rethrow.
- Design: the existing `catch` turns errors into an area error. Leave that unchanged.

Risk: a rerun after a crash, between the answer and the `:result` memo, reports the conversation's usd a second
time (the usage doc is cumulative). Rare, and the same as the lead today. Noted, not fixed.
Verify: tsc. Read both call sites against `runSubagent`'s reporting.

### B98: a stacked PR seeds the shared design index with a feature-branch commit (`src/checks/design/task.ts:315-324`)
Confirmed. `want = p.stackedOn ? (current ? undefined : p.mergeBase) : p.baseSha`. The merge base of a stacked PR is
on the parent PR's branch. Once seeded there, `isAncestor(current, defaultTip)` is usually false, so the index never
moves again.

Change:
- `Prepared` gets `defaultSha?: string` (optional, because older checkpointed `Prepared` docs don't have it).
  `prepare()` already resolves the trusted config commit, `configSha` (the default-branch tip for stacked PRs, the
  base-branch tip, which is the default branch, otherwise). Store it as `defaultSha: configSha`. No extra fetch.
- In design: `const want = p.defaultSha ?? (p.stackedOn ? undefined : p.baseSha);`. A stacked PR is never seeded
  from its merge base, and old checkpoints fall back safely.
- Update the comment above it (it says `Prepared` doesn't carry the default branch's SHA).

Risk: a non-stacked PR now indexes the freshly fetched tip instead of the webhook's `baseSha`. These are the same or
newer, and the forward-only guard still holds. An index that is already stuck (only on dev machines) isn't repaired.
Not deployed, so I'll leave that.
Verify: tsc. Read `prepare` to confirm that `configSha` comes from `refs/bb/base/<defaultBranch>` for stacked PRs.

### B101 (owned): cap 7 overall and whole findings only (`src/checks/design/task.ts:226, 468-497`)
Confirmed. `findings.slice(0, 7)` runs per area (8 areas give up to 56). The joined markdown is cut with
`.slice(0, 20_000)`, which cut run 2 mid-heading.

Design: a new pure module, `src/checks/design/report.ts`:

```ts
export type AreaResult = { name: string; report: string; findings: DesignFinding[] };
export function composeDesign(
  areas: readonly AreaResult[],
  opts: { cap?: number /* 7 */; budget?: number /* 20_000 */; multiArea: boolean },
): { markdown: string; kept: { area: string; finding: DesignFinding }[]; omitted: number };
```

1. **Split each report into whole findings.** The persona's format starts every finding with
   `### [lens] path:Lline`. Split `report` at `/^### \[/m` into a preamble and sections.
2. **The structured finding is the unit.** Pair it with its section:
   - by index when the counts match (the normal case);
   - otherwise by a heading that contains `path` and `L<line>`;
   - otherwise render a fallback section from the structured fields (`### [lens] path:Lline`, then **What**: title,
     **Principle**, **Refactoring**, **Cost**).

   Every kept finding thus has complete text. Sections with no structured counterpart are counted as omitted.
   Move `DesignFinding` from `task.ts` into `report.ts` and export it.
3. **Rank across areas.** Sort by rank within the area (the persona already ranks by impact), then cost
   (small < medium < large), then area order. Keep the first `cap` (7).

   **I disagree with the audit's "prefer small cost, then area order".** Cost-first would drop an area's #1
   finding, if it is a large refactor, in favour of another area's small #5. The model's own impact ranking should
   come first; cost only breaks ties. This order also spreads the 7 across areas round-robin.
4. **Build markdown from kept findings only**, in area order.
   - Multi-area: a `#### Area: <name>` header, the area's preamble (cut at a line boundary to 600 chars), then its
     kept sections. Areas with no kept finding are left out.
   - Single area: preamble + sections.
   - No kept findings at all (every area clean): the preambles, each capped at 600 chars, which are the "clean" verdicts.
5. **Budget without slicing.** If the markdown is longer than `budget`, drop the lowest-ranked kept finding and
   rebuild until it fits. If one section alone is larger than the budget, cut it at the last paragraph break under
   budget and add `_(finding text shortened)_`. Never cut mid-line.
6. If `omitted > 0`, append `_N more design finding(s) omitted._`

`task.ts` changes:
- Replace lines 468-497. `findings` is built only from `kept`, with `meta.area` when multi-area, as now. `markdown`
  comes from `composeDesign` (no `.slice(0, 20_000)`).
- Add `omitted` to `detail`? No: `detail` drives "degraded". Put it in the markdown note only.
- Keep the per-area `slice(0, 7)` in `submit_design`. It still bounds what one model can hand in.
- The output shape (`markdown`, `findings`, `status`, `detail`) is unchanged, so the product worker's renderer is
  unaffected.

Test (pins behaviour): `src/checks/design/report.test.ts`.
- 8 areas × 3 findings: 7 kept, every area's #1 is kept before any #2, `omitted === 17`, note line present.
- Counts don't match, or there are no headings: the fallback section is rendered and not dropped.
- Over budget: whole findings are dropped, and the output contains no partial `### [` heading (each `### [` line in
  the output is the same as one in the input).
- All clean: the preamble is shown.

Risk: the model's report may not follow the heading format. The fallback from the structured fields covers that.

## 6. durable / replies

### B143: wrong anchor on a learning's source link (`src/durable/tasks/reply.ts:325`)
Confirmed. Change the link to
`` `…/pull/${number}#${(ask.source ?? "issue") === "review" ? `discussion_r${ask.commentId}` : `issuecomment-${ask.commentId}`}` ``.
`?? "issue"` matches the router's default for asks recorded without `source` (`router.ts:337`). Risk: none.
Verify: tsc.

## 7. rules

### B229: the shell-injection rule matches any `.exec` (`rules/opengrep/bumblebee-blocking.yml:46-56`)
Confirmed. `$CP.exec(`…${$X}…`)` has no constraint on the receiver, so `regex.exec(`${a}`)` blocks the merge.

Change: restructure into `patterns:` + `pattern-either:` with two branches.
- **Receiver forms**: `$CP.exec` and `$CP.execSync` (with and without trailing args), plus
  `metavariable-regex` on `$CP`:
  `^(cp|childProcess|child_process|childProc|proc|shell|require\(\s*["'](node:)?child_process["']\s*\))$`.
- **Bare forms**: `exec(…)`, `exec(…, ...)`, `execSync(…)`, and `execSync(…, ...)` (the last one is missing today),
  unconstrained.

**I disagree with gating the bare forms on a `child_process` import.** The usual idiom is
`const exec = promisify(require("child_process").exec)` or a re-export from a helper module. An import gate would
miss those (false negatives on a blocking security rule). A bare `exec(`…${x}…`)` that isn't a shell is rare. The
regression in the audit (`regex.exec`, `db.exec`) is all receiver forms, and those are fixed.

Test (named by the audit): `src/scanners/opengrep-rules.test.ts`. It writes a fixture `.ts` file into a temp dir at
test time, so the repo holds no file that would trip Bumblebee's own scan. It runs
`opengrep scan --config rules/opengrep/bumblebee-blocking.yml --json <dir>` and asserts that the rule
- fires on `cp.exec(\`ls ${d}\`)`, `child_process.execSync(\`rm ${f}\`)`, `exec(\`x ${y}\`)` and
  `execSync(\`x ${y}\`, {})`;
- does **not** fire on `/x/.exec(\`${s}\`)`, `regex.exec(\`${a}\`)` or `db.exec(\`select ${t}\`)`.

The binary comes from `BB_TOOLS_DIR` or `PATH`. `it.skipIf` skips the test when the binary is absent: the worktree
has no `.tools/`. Phase 2 runs it once with `BB_TOOLS_DIR=/Users/abhishekvash/Projects/Personal/bumblebee/.tools`
and records the result in the commit message. Rule count stays 13 (`docs/scanners.md`).
Bump `POLICY_VERSION` (`src/scanners/policy.ts`)? Its comment asks for a bump when blocking policy changes, and the
blocking rule set does change, so: yes, `2026-11-21.2`. One line.

## 8. docs

### B231 (`docs/checks.md:10`, `:18`)
Confirmed: `checks.ts:235` routes `deep` to `main` (Opus) and `fast` to `check` (Sol high). Change the frontmatter
comment to `# fast (default): Sol, the focused-check tier | deep: Opus, the main review model`. In "Three modes",
item 1, change "a fast-tier reviewer" to "a reviewer on the check's model tier".

### B232 (`docs/scanners.md:10`, `:16`)
Confirmed: `checks.ts:123-124` + `gate.ts:39` fail the gate for a failed blocking deterministic check, and
`cli.ts:53` has `refresh-osv`. Changes:
- ast-grep row, "Fails closed?": "blocking checks: yes (missing or invalid rule, tool failure); advisory checks: the
  failure is listed".
- Line 16: "Manual refresh: `docker compose exec bumblebee node src/cli.ts refresh-osv` (calls the server's admin
  socket)", in the same style as `docs/setup.md:54-56`.

## 9. scanners

### G4 (owned): fallow stays out of the review (`src/durable/tasks/review.ts:458-461`, `:521-528`)
Confirmed, and worse than the audit says. fallow findings are deterministic and `low`. In `aggregate()`,
deterministic findings skip the `minSeverity` filter. Without a consolidator placement (`ai: false`, consolidation
failed or skipped), all ~198 would post as **inline comments**. In run 2, only the consolidator's "summary"
placement kept them off the diff.

Change:
- `src/scanners/policy.ts`:
  - add `listOnly?: true` to `ScannerPolicy`, with the doc comment "counted in the scanner table and listed in the
    check run; never reviewed, ledgered or commented";
  - set it on `fallow`;
  - export `isListOnly(scanner: string): boolean` and `reviewedFindings(scans): Finding[]` (findings of scans that
    aren't list-only).

  No `POLICY_VERSION` bump for this part, since blocking doesn't change. (B229 bumps it anyway.)
- `review.ts:458` (consolidator pool `nonSecurity`): filter out `isListOnly(s.scanner)` scans.
- `review.ts:523` (`allFindings` → `aggregate` → ledger): replace `scans.flatMap((x) => x.findings)` with
  `reviewedFindings(scans)`.
- `computeGate(scans, …)` keeps the full scan list (fallow never blocks anyway).
- `completedScanners` is unchanged. Before the change, a PR's ledger could hold old fallow entries; they would be
  marked fixed once. No deployment exists, so that transition is moot.
- The scanner table already shows `sc.findings.length` per scanner (the count stays). No change to `renderSummary`:
  that is the product worker's.
- Check run: in `src/review/render.ts`, add `listOnlyText(scans, cap = 100)`.
  - It renders `### fallow (advisory, not reviewed): N finding(s)` and up to 100 rows
    `` - `path:line` rule: title ``, sorted by path then line, then `…N more not listed`.
  - `renderCheck` appends it **after** `overflow`. The 60k `cap()` cuts from the end, so it drops the lowest-value
    text first.
  - This is a 2-line change inside `renderCheck` plus a new function at the end of the file, to keep the merge
    surface with the product worker small.
- `claimsFor` (`funnel.ts`): no change. It only takes advisory findings at medium or above, and fallow emits `low`.

Test (pins behaviour): `src/scanners/policy.test.ts`.
- `reviewedFindings` drops fallow and keeps ruff and hadolint.
- `listOnlyText` caps at 100 rows, adds the "more" line, and returns `""` with no list-only findings.

Risk: fallow duplication is now visible only in the check run (the audit accepts this). Zizmor and hadolint are
unchanged.

## Coordination notes for the product worker / coordinator
- Shared files and my hunks:
  - `src/durable/tasks/review.ts`: two filter lines at 458 and 523;
  - `src/review/render.ts`: `renderCheck` body (2 lines) + a new `listOnlyText` at the end;
  - `src/review/funnel.ts`: `huntStage` only;
  - `src/review/pipeline.ts`: `prepare` and `Prepared`.
- `DesignOutcome` keeps its shape. `markdown` is now whole findings, at most 7 overall. A renderer that folds design
  into one-line rows can use `findings` (title, path, line, `body` = principle → refactoring (cost), `meta.area`).
- vitest is added here (step 0). See the lockfile-conflict note.

## Ordered checklist (Phase 2)
Before each commit: `npx tsc --noEmit`, `npx biome check src` and `npx vitest run`, all green. Commit with
`git -c user.email=bot@bumblebee.local -c user.name=bumblebee commit`. No push, no merge, and no Bumblebee review
or model-calling runs.

1. [ ] `pnpm install --frozen-lockfile`; `pnpm add -D -E vitest`; `vitest.config.ts` (include `src/**/*.test.ts`);
   `"test"` script; B171 fix + `areas.test.ts` as the first real test. Commit "Test runner (vitest) + B171".
2. [ ] B38 (+ `env.test.ts`), B29 (schema removal + config error). Commit.
3. [ ] B231, B232 docs. Commit.
4. [ ] B13 server timeouts + Caddyfile keepalive. Commit.
5. [ ] B227 (+ `prompts.test.ts`), B51, B65. Commit.
6. [ ] B71: `commitMessages` in `git/workspace.ts`, hunt input, `huntStage`. Manual `git log` check. Commit.
7. [ ] B226 merge check in `prepare`; B98: `Prepared.defaultSha`, design `want`. Manual scratch-repo check of the
   `rev-list`. Commit.
8. [ ] B33: `conversationUsage` helper, design + reply reporting; B143 anchor. Commit.
9. [ ] B229 rule restructure + `opengrep-rules.test.ts`; run once with
   `BB_TOOLS_DIR=/Users/abhishekvash/Projects/Personal/bumblebee/.tools`; `POLICY_VERSION` bump. Commit.
10. [ ] B101: `src/checks/design/report.ts` + `report.test.ts`; wire into `task.ts`. Commit.
11. [ ] G4: `listOnly` policy + helpers, `review.ts` filters, `listOnlyText` in the check run, `policy.test.ts`.
    Commit.
12. [ ] Final full `tsc` / `biome` / `vitest` run; `git log` review of the branch; report back.
