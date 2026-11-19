# M0 spike: ck index cost (step 4): partial, stopped early

Status: **stopped early at the user's request** (the laptop was running hot). The result is already decisive enough to change the plan.

## What we measured
- `profound-rep-monorepo`: 1,741 source files, 33 MB, `ck 0.8.1`, model `jina-code`, on a 10-core / 16 GB Mac.
  - After **~2 h**, the manifest had **381 / 1,741 files**. That's about 3 files/min, so a full build would take **~9 h**. The index for those 381 files was already 14 MB.
- The `bge-small` rerun was killed after 45 s, while it was at about 560% CPU, before it produced any numbers.

## Conclusions for the plan
1. **jina-code on CPU is far too slow** for "lazily build on the first PR". Building it inside a review is not viable.
2. The index has to be a **background, off-hours, resumable job**, throttled to 1–2 cores (`nice` + `taskpolicy`/cgroup CPU quota in Docker). It must never run during reviews. The design check runs degraded until the index exists, as the plan already allows.
3. Prefer a **smaller embedding model** (`bge-small`, the ck default) for v1, and re-run this benchmark **on the VM, not the laptop**, before committing. jina-code stays an option if the VM has a GPU or plenty of cores.
4. Refresh after the first build is incremental (only changed files). We still need to measure its speed on the VM.
5. Disk: ~37 KB/file with jina-code, so ~60 MB for a 1.7k-file repo. Fine.

## To finish on the VM (not the laptop)
`CK_MODEL=bge-small TIMEBOX=1800 spikes/index/bench.sh <3 largest repos>`. Record the full-build time, a no-op refresh, a 10-file incremental refresh, and the index size.

## Portability test (copying a seed index)
On a small copied index (`/tmp/bb-ck-port`), with ck 0.8.1 and bge-small:
- Copied to another absolute path, with **every file mtime reset**: `ck --index` re-embedded **0 files** (0.1 s), and search worked.
- One file changed: **only that file** was re-embedded ("1 updated, 3 already current").
- So ck keys files by **relative path + SHA-256 content hash**. A seed index built elsewhere (e.g. on an M5 Pro, where jina-code took ~2 h for the monorepo) can be imported, and later merges only re-embed what changed.
- Conditions for reuse:
  - the same embedding model (recorded in `.ck/manifest.json`);
  - the same ck `chunk_hash_version` (pin the ck version);
  - the same source-only, repo-relative layout (build the seed with the same filter as `bench.sh` / `bumblebee index build`).
- Plan change: add `bumblebee index import <repo> <seed.tgz>`. The server never does a cold full build during reviews; it does an off-hours, throttled, resumable build only when no seed exists.

## GPU
ck 0.8.1 is CPU-only and can't call an external embedding endpoint. GPU (or a cloud embedding service) would need a pluggable embedder in Bumblebee instead of ck. Deferred to M7. See the options discussed with the user.
