# Area C (scanners, gate, render): report

Branch: `fix-c-scanners-gate-render`. Commits: `ed62afd` (rules), `343bd7d` (scanners), `dc73fe0` (review).
`npx tsc --noEmit`: 0 errors. `npx biome check src`: 0 errors in touched files. Two errors remain in files I did not touch and which are already at HEAD: `src/atlas/structure.ts:141` noAssignInExpressions and `src/index/embed.ts:146` useIterableCallbackReturn. They are out of scope, so I listed them below.

Tool behaviour was checked locally with the pinned binaries: opengrep 2.0.0, betterleaks 1.10.1, osv-scanner 2.7.1, ast-grep 0.51.3, hadolint, actionlint, zizmor and fallow. No AI or paid API was called.

## Findings

| id | verdict | reason | commit |
|---|---|---|---|
| 1 | REAL | Reproduced: `yaml.load(s, yaml.SafeLoader)` flagged. Added positional SafeLoader/CSafeLoader exclusions | ed62afd |
| 2 | REAL | Reproduced: literal `exec.CommandContext(ctx,"sh","-c","ls")` flagged. Added the literal exclusions | ed62afd |
| 3 | REAL | `byLoc` dropped same-origin findings. It now dedupes only across origins and never drops a finding placed inline | dc73fe0 |
| 4 | REAL | The proximity merge now runs only in the legacy pass (findings with no funnel placement) and needs the same side and category | dc73fe0 |
| 5 | NOT A BUG (as described) | Deterministic losers stay visible on purpose: they keep their own fix and resolve lifecycle. The real issue was #3/#4, now fixed; only non-deterministic losers are hidden | dc73fe0 |
| 6 | REAL (partial) | The summary now re-lists open summary-only entries from earlier runs. The truncation half needs review.ts (see below) | dc73fe0 |
| 7 | REAL, needs another area | The outbox reuses the old resolved thread for a returning fingerprint. Fix belongs in `src/github/outbox.ts` (below) | — |
| 8 | REAL | Deterministic `check:` entries can now be marked fixed when the check reran on that file. Scanner fixes need the scanner's `covered` paths (new `ScanResult.covered`, `AggregateInput.scannerCoverage`); review.ts must pass the map (below) | 343bd7d, dc73fe0 |
| 9 | REAL | `ai:main`, `ai:batch` and `ai:lead` get "do not repeat" ledger slices, so their silence no longer yields possibly-fixed. Per-batch file coverage would still need pipeline.ts | dc73fe0 |
| 10 | REAL | Each deterministic finding now gets its own thread (group key is the fp) | dc73fe0 |
| 11 | REAL | `--` before ast-grep operands, and targets limited to regular files inside the worktree. prDiff already uses `--`. Literal pathspecs would be a workspace.ts change (minor) | dc73fe0 |
| 12 | REAL | Timeouts and signals are now a spawnError (types.ts). ast-grep only accepts exit 0/1 (tested: a bad rule exits 8) and validates the JSON shape. Failed blocking checks reach the gate (#15) | 343bd7d, dc73fe0 |
| 13 | REAL | Blocking deterministic checks run on `prPaths` (all PR paths) when it is given. review.ts must pass it (below) | dc73fe0 |
| 14 | REAL | A `rule:` with no base file now fails the check (and blocks if it is a blocking check) instead of becoming an AI check | dc73fe0 |
| 15 | REAL | `ChecksOutcome.failedBlocking` plus `computeGate({failedBlocking})` count as incomplete, so the gate fails. review.ts must pass it (below) | dc73fe0 |
| 16 | REAL | ast-grep reruns on the rename-aware merge-base copy; matching hits are `preexisting` and do not block. review.ts must pass `mergeBase` (below) | dc73fe0 |
| 17 | REAL | Hit excerpts are wrapped in `untrusted()`; the instruction stays outside it | dc73fe0 |
| 18 | REAL | `model: deep` now uses the `main` (Opus) role, `fast` uses `check` | dc73fe0 |
| 19 | REAL | Prompt lists at most 200 hits and says how many were omitted; the diff budget shrinks by the size of the hit list | dc73fe0 |
| 20 | REAL | Each finished AI check result is saved in `runtime.memo("check-result:<name>")` and reloaded on rerun | dc73fe0 |
| 21 | REAL | Deterministic fingerprints keep case. Opengrep and checks add `#n` to the 2nd and later identical hits in a file | 343bd7d, dc73fe0 |
| 22 | REAL | Non-deterministic `check` origins now include the title in the fingerprint | dc73fe0 |
| 23 | REAL | Gate reasons are redacted and cut to 300 chars. Scanner details are redacted in the registry before checkpointing. Betterleaks stderr is redacted | 343bd7d, dc73fe0 |
| 24 | DUPLICATE of 13 + 15 | | dc73fe0 |
| 25 | DUPLICATE of 21 (+ 49 for betterleaks) | | |
| 26 | REAL | `parseFps` accepts only the trailing `run`+`fp` footer. Marker look-alikes in model text are neutralized. Checking the author against the expected run is in outbox/reply (below) | dc73fe0 |
| 27 | REAL (style) | `originLabel` now uses a `switch` plus an `aiLabel` helper | dc73fe0 |
| 28 | REAL (output half) | Comment title, body and suggestion, the whole summary, and the Check Run go through `redactSecrets`. Redacting model *input* needs the prompts/pipeline (below) | dc73fe0 |
| 29 | REAL | The suggestion is emitted only when the anchor is RIGHT side and exactly matches the finding's start and end lines | dc73fe0 |
| 30 | REAL | Check Run text and summary are cut at a line boundary with an "N more line(s) omitted" note | dc73fe0 |
| 31, 32 | REAL (perf) | `lineReader` reads each file once per scan | 343bd7d |
| 33, 34 | REAL | A baseline error now gives `tool_failed` | 343bd7d |
| 35, 36 | REAL | Head and base get separate config dirs (`cfg-head`, `cfg-base`) | 343bd7d |
| 37 | REAL | `--` before ruff, hadolint, actionlint and zizmor operands (each tested to accept it) | 343bd7d |
| 38, 39, 42 | REAL | hadolint and actionlint always get an explicit config (from base, or empty). zizmor gets `--no-config`; fallow gets `-c` with an empty config | 343bd7d |
| 40, 41 | REAL | A nonzero hadolint exit is now an error (tested: a missing file exits 1). Bad JSON is an error too | 343bd7d |
| 43, 44 | REAL (style) | Zizmor severity is now a lookup. Others in scope: opengrep `sev` (#51) and registry (#89); consolidate, jev.ts and router are out of scope | 343bd7d |
| 45, 46 | REAL (perf) | `advisory(..., { ownBaseline: true })` for fallow skips the base export | 343bd7d |
| 47, 48 | REAL | `--diff-merges=remerge` in log-opts. Tested: a secret added only in a conflict resolution went from 0 leaks to found, and a clean merge did not add main-side commits | 343bd7d |
| 49, 50 | REAL | The betterleaks anchor includes the commit, so each leak (and its waiver) is per commit | 343bd7d |
| 51 | REAL (style) | Severity lookup table | 343bd7d |
| 52 | REAL | `--` before opengrep targets (tested) | 343bd7d |
| 53, 54 | REAL | The opengrep `errors[]` array is checked. Anything except tolerated syntax/partial-parse warnings gives `tool_failed`. Tested: a memory-limit "Other syntax error" is not tolerated | 343bd7d |
| 55, 56 | REAL | Shared `regularFiles()` (lstat, realpath inside root) used by opengrep, advisory and checks | 343bd7d |
| 57, 58 | REAL | `exportBase()` follows renames (`diff -M --name-status -z`) and writes the base copy under the head path | 343bd7d |
| 59, 60 | REAL | `exportBase` lists base blobs with `ls-tree -z`; a read failure on a path that exists gives `tool_failed` | 343bd7d |
| 61 | NOT A BUG (main claim) | Tested on opengrep 2.0.0: explicit targets ignore `.semgrepignore` (both cwd and git root), so a PR can't shrink head coverage. I removed the dead base write and documented this in the file header | 343bd7d |
| 62, 63 | REAL | The baseline key now uses the matched span (byte offsets), not the whole display line | 343bd7d |
| 64 | REAL, needs another area | Nothing schedules `refreshOsvDb`; it is only the admin command. Needs the reconciler (below) | — |
| 65 | REAL | Refresh no longer accepts exit 128 and checks for an `all.zip` per probe ecosystem before stamping. The `rules/osv-probe` "absent" claim was a snapshot artefact; probes now cover all 10 MANIFEST ecosystems | ed62afd, 343bd7d |
| 66, 67 | REAL | 128 counts as clean only for "found 0 packages" with no extraction error (tested on a malformed lockfile). Trees with zero manifests skip the scan | 343bd7d |
| 68, 69 | REAL | `ls-tree -z` | 343bd7d |
| 70, 71 | REAL | `node_modules` is matched as a whole path component | 343bd7d |
| 72, 73 | REAL | Added `pubspec.lock` and `mix.lock` (tested: osv 2.7.1 extracts both); the probe has a manifest for each ecosystem | ed62afd, 343bd7d |
| 74, 75 | REAL | A missing stamp gives `infra_unavailable`; never online | 343bd7d |
| 76, 77 | REAL | The base `osv-scanner.toml` is staged in scratch and passed with `--config` to both scans | 343bd7d |
| 78, 79 | REAL | Refresh writes to `snapshots/<ts>` and atomically repoints the `current` symlink. A scan resolves it once for both trees. The previous snapshot is kept | 343bd7d |
| 80, 81 | REAL | `cvssToSeverity` rejects non-finite or out-of-range scores, which then count as unknown | 343bd7d |
| 82 | REAL | `malicious === true` always blocks | 343bd7d |
| 83, 84 | REAL | The opengrep policy requires `confidence: HIGH` (rule metadata passed in). The pickle rule stays MEDIUM, so it no longer blocks. POLICY_VERSION bumped | 343bd7d |
| 85, 86 | REAL | Removed the dead govulncheck/checkov entries. ast-grep and the advisory scanners now take their blocking decision from `POLICIES` | 343bd7d, dc73fe0 |
| 87, 88 | REAL | `BB_TOOLS_DIR` is resolved to an absolute path | 343bd7d |
| 89, 90 | REAL (style) | Guard clauses | 343bd7d |
| 91, 92 | REAL | Per-scanner scratch is removed in `finally` after the run and its retry; checks scratch is removed at the end | 343bd7d, dc73fe0 |
| 93, 94 | REAL (partial) | Retry is skipped when aborted, and advisory exec calls now get `ctx.signal`. The review task still doesn't pass `runtime.signal` (below) | 343bd7d |
| 95, 96 | REAL | The breaker counts only `infra_unavailable` and spawn errors (`E…:`), not repo-specific `tool_failed` | 343bd7d |
| 97, 100 | REAL, needs another area | Dropping privileges to `bbtool` needs the Dockerfile, worktree permissions and a uid/gid or setpriv wrapper. That is a deployment change, not a one-file fix; listed below | — |
| 98, 99 | REAL | `maxBuffer` lowered from 256 MiB to 64 MiB per child; over-budget output is a spawn error, so the scan is incomplete | 343bd7d |
| 101, 102 | REAL | A killed or timed-out child gives `spawnError`, never a synthetic exit 1 | 343bd7d |

## Needs another area

1. **`src/durable/tasks/review.ts` (ai phase, `checksInput`)**: add `prPaths: p.changedPaths.filter((f) => !matchesAny(f, p.base.config.exclude))`, `mergeBase: p.mergeBase` and `signal: runtime.signal`. Without these, #13, #16 and #93 stay delta-only, keep their old blocking behaviour, and can't be cancelled.
2. **`src/durable/tasks/review.ts` (publish)**: `computeGate(scans, ledger, { checkFindings: ..., failedChecks: w.checks?.failedBlocking ?? [] })` (#15). Also pass `scannerCoverage: new Map(scans.filter(s => s.covered).map(s => [s.scanner, new Set(s.covered)]))` to `aggregate` (#8). The `Work.checks` type there picks up `failedBlocking` from `ChecksOutcome`.
3. **`src/durable/tasks/review.ts` (scan phase) / `src/review/pipeline.ts` `scan()`**: pass `signal: runtime.signal` into `runScanners` ctx (#93/94).
4. **`src/config/repo-config.ts` `SCANNER_FILES`**: add `.github/actionlint.yaml`. Until then actionlint always uses an empty config: safe, but a repo's base config is ignored.
5. **`src/github/outbox.ts` `postComments` / `src/durable/tasks/reply.ts`** (#7, #26): reconcile pending writes by `runMarker(runId)` plus fp, not fp alone, so a returning fixed finding gets a new thread or an explicit reopen. reply.ts should take the fp from the trailing footer only; `parseFps` now enforces that.
6. **Reconciler (`src/durable/tasks/reconcile.ts` or server)** (#64): call `refreshOsvDb` about every 12h and log or alert on `ok:false`. Note: the DB now lives under `<dbDir>/current`; an existing flat cache is still read until the first refresh.
7. **Model input redaction (#28, input half)**: run `redactSecrets` on diffs and file reads given to reviewers (`src/agents/prompts.ts` / tools). Output is already redacted at render time.
8. **#6 truncation half (`review.ts`)**: set `inSummary` only for rows that actually survived summary truncation.
9. **#9 per-batch coverage (`src/review/pipeline.ts`)**: emit `ranOrigins` per file covered by a successful batch, not per reviewer.
10. **#97/#100 (Dockerfile + `src/scanners/types.ts` exec + workspace permissions)**: run scanners as `bbtool` (uid/gid on execFile or setpriv), with scratch and worktree readable by it, or remove the Dockerfile claim. This is a deployment design decision.
11. **docs/scanners.md**: ast-grep row now "fails closed for blocking checks"; opengrep "HIGH confidence"; osv probe ecosystems and snapshot layout.
12. Biome errors already at HEAD: `src/atlas/structure.ts:141`, `src/index/embed.ts:146`.

## Unsure

- **Betterleaks identity (#49)**: it now includes the commit, so a rebase gives a leak a new fingerprint and an existing waiver no longer applies. I chose that because it fails safe for secrets.
- **Tolerated opengrep error types** are `PartialParsing`, `Syntax error` and `Lexical error` (at warn level). A PR with broken syntax is still analysed where it parses, which matches the old behaviour. Anything else (timeouts, memory limits) now fails closed and may surface new `tool_failed` results on huge files.
- **Policy for focused checks (#12/#15)**: blocking deterministic checks now fail closed. docs/scanners.md said "no (check failure is listed)", so it needs updating (item 11).
- **Opengrep span key (#63)** uses byte offsets into the file read from disk. For files with CRLF or multibyte text, offsets are bytes, which is why I slice a Buffer.
- **POLICY_VERSION** bumped to `2026-11-21.1`.
