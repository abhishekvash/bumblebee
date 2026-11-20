# Report: E-design-atlas-config

Branch: `fix-e-design-atlas-config`. Commits:
- `0f32e9d` atlas (structure, context, history) + new shared `src/index/blobs.ts`
- `677fed9` config (repo-config)
- `b79a39f` atlas lint fix
- `54dbe8e` index (embed)
- `2f04574` design check (task.ts, jev.ts, jev.py)

Final state: `npx tsc --noEmit` reports 0 errors. `npx biome check src` exits 0 (only warnings that were already there). Checks were static only. I also ran a few offline sanity checks: built the import graph of this repo, chunked a file, and ran `jev.py extract`/`screen` on a scratch repo with no key. None of them called an API.

| ids | verdict | reason | commit |
|---|---|---|---|
| 1, 2 | REAL | One-entry graph cache: head and merge-base graphs evicted each other. Now keeps the 8 most recently used SHAs (mtime LRU). | 0f32e9d |
| 3, 4 | REAL | Shared `.tmp` path and pruning that also matched temp files. Now unique temp names, pruning only of published `imports-<sha>.json`, cache I/O best-effort, and `graphFor` failures caught in `atlasContext` so history survives. | 0f32e9d |
| 5, 6 | REAL | The 200-PR cap used insertion order. Now sorted by `updatedAt` descending. | 0f32e9d |
| 7 | REAL | Atlas text (repo path names) went into the prompt unwrapped. Now wrapped with `untrusted("atlas", …)` after truncation. | 0f32e9d |
| 8, 9 | REAL | Waivers counted as suppressions. Added `RuleStats.waived`; the noise signal uses suppressions only. | 0f32e9d |
| 10, 11 | REAL | Threshold compared against the rounded rate. Now `suppressed*2 >= total`. | 0f32e9d |
| 12, 14 | REAL | `import './x'` and `from . import mod` were missed. `TS_IMPORT` now accepts `import '...'`; `from X import a, b` tries `X.a` and `X.b` as submodules as well as `X` (parenthesised lists too). | 0f32e9d |
| 13, 15 | REAL (mitigated) | The lazy `[^'"]*?` could scan to the end of the file. Gaps are now bounded (`[^'";]{0,4000}?`), so each candidate does bounded work. No full tokenizer, to keep the change small. | 0f32e9d |
| 16, 17 | REAL | Go import specs with trailing `//` or `/* */` comments were skipped. `GO_IMPORT` now allows them, and dot or underscore aliases. | 0f32e9d |
| 18, 19 | REAL | The comment stripper ate `/*` inside strings, and a `null` config or non-array `paths` threw. Now a string-aware JSONC stripper, with shape checks (`isRecord`, `Array.isArray`, string targets). | 0f32e9d |
| 20, 21 | REAL | The first alias that matched won, and exact aliases were treated as prefixes. Now TypeScript's order: innermost project root, then exact before wildcard, then longest prefix. | 0f32e9d |
| 22, 23 | REAL | The suffix fallback ran before the exact `__init__.py` check. Exact candidates are now checked first, the suffix fallback applies only to absolute imports, and it only searches the `.py` list. | 0f32e9d |
| 24 | REAL | Quoted paths from `ls-tree`. Now `ls-tree -r -l -z`, shared by structure.ts (sources and tsconfig discovery) and embed.ts (new `src/index/blobs.ts`). | 0f32e9d, 54dbe8e |
| 25, 26 | REAL | One `git show` per file, and size checked only after reading. Sizes now come from `ls-tree -l` before any read, and blobs are read through batched `git cat-file --batch` (≤32 MiB per process). The index uses the same reader. | 0f32e9d, 54dbe8e |
| 27, 28 | REAL | An exact module-path import (the root package) was dropped. It now maps to `goDirs.get("")`. | 0f32e9d |
| 29, 30 | REAL | Prototype keys on plain objects. Both maps are now created with `Object.create(null)`, and `whoUses` checks `Object.hasOwn`, which also covers graphs loaded from the JSON cache. | 0f32e9d |
| 31 | NOT A BUG (accepted) | ruff S607: `fish -c` in `resolve_key` (jev.py:115) is a dev-only fallback. The server always passes `TYPESAFE_API_KEY` in the env (task.ts `jev()`), and failures are caught. | – |
| 32 | NOT A BUG | ruff S110: the try/except/pass in `resolve_key` is the intended best-effort probe. | – |
| 33, 34 | NOT A BUG | ruff S310: the URL is the operator-set `TYPESAFE_BASE_URL` (jev.py:85), not PR input. | – |
| 35, 44, 45, 46, 53 | NOT A BUG | ruff S603: every subprocess call takes an argv list with no shell. I also added `--` before the jgrep sentence. | – |
| 36, 37 | REAL | Go files were included but `extract` found no Go symbols. Added Go `func`/method (qualified by receiver) and `type` extraction, and `.go` in directory expansion. | 2f04574 |
| 38, 39 | REAL | Explicit file roots skipped excludes, and symlinks could escape the repo. `iter_source_files` now applies `is_source` and excludes to explicit files, resolves every path, and rejects anything outside the repo. | 2f04574 |
| 40, 41 | REAL | The empty native-search result lacked `errors`. It now returns `errors: []`. | 2f04574 |
| 42, 43 | REAL | More than `max_questions` sentences exceeded the per-request cap. Sentences are now batched too, and results merge by query id. | 2f04574 |
| 47, 48 | REAL | rg and grep omitted the filename for a single-file root. Added `--with-filename` and `grep -H`. | 2f04574 |
| 49, 50 | REAL | The native engine returned before the lexical fallback. Partial hits are kept and the symbol-name rg fallback is added when batches fail. | 2f04574 |
| 51, 52 | REAL | jgrep read excluded files. It now gets only the allowed, contained files, and returns nothing when that list is empty. | 2f04574 |
| 54, 55 | REAL | A missing `structure` answer was read as 0, so review was skipped. Both the TS port and jev.py now require a finite score in [0, 2], and fall back to `full` otherwise. | 2f04574 |
| 56 | NOT A BUG | Style only (nested ternaries). No rule in the repo requires a change (no `.opencodereview` checklist in the tree), and the behaviour is correct. | – |
| 57, 68 | REAL | `screenWithPort` was unreachable. `design_screen` now uses the TS port by default (on a classifier error it falls back to manual review); `BB_JEV_IMPL=py` uses jev.py, which now also receives `TYPESAFE_MODEL` and `TYPESAFE_BASE_URL`. | 2f04574 |
| 58, 77, 78 | REAL | The key from `TYPESAFE_API_KEY_FILE` never reached Jev. `Jev` now gets `services().config.TYPESAFE_API_KEY` and passes it as `apiKey` to `models.classify`; jev.py gets it in its env. No change to env.ts was needed. | 2f04574 |
| 59, 60 | REAL | Design tools read paths the model chose, outside the worktree. jev.py `read_range`, `cmd_extract` (including rglob entries), `ask-files` and `ck_mirror` now resolve paths and reject anything outside the repo. TS `readRange` does the same, and only reads regular files. | 2f04574 |
| 61, 107, 108 | REAL | Self-range exclusions were applied to every query. `search()` now takes per-query `self` ranges; plain strings still work, for the spikes. | 54dbe8e, 2f04574 |
| 62, 63 | REAL | A semantic search error aborted the tool before the literal grep. It is now caught, the tool reports `DEGRADED SWEEP`, the area result records it, and the outcome status becomes `degraded`. | 2f04574 |
| 64, 65 | REAL | Candidate text came from the PR checkout. It is now read from the mirror at `snap.sha`. | 2f04574 |
| 66, 67 | REAL | Each search overwrote `hits.json`. Results now merge into a per-binding map keyed by query id, written atomically. `design_screen` returns an error for an unknown id. | 2f04574 |
| 69 | REAL | The submission lived only in memory. `submit_design` writes `result.json` before acknowledging; after the wait, the area loads it if needed and memoizes `${memoKey}:result`, and a rerun returns the memoized result. | 2f04574 |
| 70 | REAL | `ai: false` was ignored. `runDesignCheck` now returns `disabled` first. | 2f04574 |
| 71, 104 | REAL (partly fixed) | The index never refreshed. For a non-stacked PR it now rebuilds to `p.baseSha` when that is newer than `current` (forward only, checked with `isAncestor`); the rebuild is incremental through the vector cache. Stacked PRs keep the existing snapshot. See "Needs another area" for the rest. | 2f04574 |
| 72, 102, 103 | REAL | Concurrent builds raced on shared temp files. Builds are now serialized per directory in the process and skipped when `current` already equals the SHA; staging files are unique; `loadSnapshot` retries once when the generation it read was pruned. | 54dbe8e |
| 73, 74 | REAL | The no-source skip came after triage, index build and admission. It now runs first. | 2f04574 |
| 75, 76 | REAL | PR filenames were read as Git pathspecs. Added `--literal-pathspecs` to the area diff. | 2f04574 |
| 79, 80 | REAL | `BB_DEV_CONFIG_DIR` replaced the base-branch policy outside dry runs. It is now honoured only when `services().dryRun` is set. | 677fed9 |
| 81, 82 | REAL | YAML parse errors threw out of prepare. `config.yml` and check frontmatter parse errors now go into `configErrors`. | 677fed9 |
| 83, 84 | REAL | A check whose rule file was missing silently ran as an LLM check. It now gets a config error and is not run. | 677fed9 |
| 85, 86 | REAL | An unmatched `{` caused an infinite loop. It is now treated as a literal `\{`. | 677fed9 |
| 87, 88 | REAL | Declarations over 120 lines lost their tail, and the cap could cut text the stored range still covered. Continuation chunks now cover the whole declaration, bounded by bytes and lines, and each range matches the embedded text exactly. | 54dbe8e |
| 89, 90 | REAL | The vector cache grew without bound. Byte budget `BB_EMBED_CACHE_MAX_BYTES` (default 2 GiB); oldest first, never the current snapshot's hashes. | 54dbe8e |
| 91, 92 | REAL | Batches ignored the token limit. Requests are now packed to ≤250 KB of UTF-8 and ≤96 inputs, and each input is ≤6000 bytes, so the token counts stay under the limits. | 54dbe8e |
| 93, 95 | REAL | No timeout. Each attempt now has a 60 s timeout, the task signal is passed through requests and backoff waits, and network errors are retried. | 54dbe8e, 2f04574 |
| 94 | REAL (partly fixed) | `ai: false` now stops indexing and search (see 70). A separate default-off opt-in for sending code to OpenAI is a product decision; I did not make it (see "Unsure"). | 2f04574 |
| 96, 97 | REAL | Responses and cache entries were not validated. Now exactly one unique index and a finite `EMBED_DIMS` vector per input; cache writes are atomic; short or non-finite cache entries count as misses. | 54dbe8e |
| 98, 99 | REAL | Index build memory was unbounded. Chunk budget `BB_INDEX_MAX_CHUNKS` (default 100k, about 400 MiB matrix), and cache reads in batches of 256. | 54dbe8e |
| 100, 101 | REAL | Successful batches were thrown away when a later one failed. Each validated batch is now cached as it lands (`onBatch`). | 54dbe8e |
| 105, 106 | REAL (mitigated) | Scoring blocked the event loop. Search now keeps a bounded top-k instead of sorting every chunk, and yields between queries. Each query's scan is still synchronous; a worker thread would be a larger refactor. | 54dbe8e |

## Needs another area
- **`kick_index` effect has no consumer** (ids 71, 104). In `src/durable/router.ts` and the server/effects handler, handle `{kind:"kick_index", repo, sha}` by calling `buildSnapshot(mirror, sha, <paths.index>/<owner__repo>, {cacheDir: <paths.index>/cache})`, only when `OPENAI_API_KEY` is set and the base config has `ai` and `checks.design` on.
- **Stacked PRs and the default-branch SHA** (ids 71, 104). In `src/review/pipeline.ts`, add `defaultSha` to `Prepared`: the `configSha` it already resolves for stacked PRs, otherwise `co.mergeBase` or `baseSha`. `runDesignCheck` could then use `p.defaultSha` instead of its stacked fallback.
- `src/durable/tasks/review.ts` `runDesign` could also check `p.base.config.ai`. This is redundant now that `task.ts` checks it.

## Unsure
- **id 94:** I did not add a separate default-off opt-in for OpenAI embeddings, because that changes defaults for every repo. It needs an operator decision.
- **TS screen port and `TYPESAFE_BASE_URL`:** the port uses pi-ai's `typesafeProvider`. I did not confirm that it honours `TYPESAFE_BASE_URL`; jev.py does.
- **Build serialization is in-process only:** it assumes one server process per data dir. Staging names are unique, so separate processes no longer clobber each other's files, but they can still both build.
- **Index refresh is now automatic:** non-stacked reviews refresh the index to the base tip. That costs an incremental embedding pass for changed chunks when the default branch moves.
