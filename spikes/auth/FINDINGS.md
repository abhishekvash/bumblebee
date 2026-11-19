# M0 spike: auth + one real review per provider (step 2)

`node spikes/auth/measure.ts <codex|claude> <repo> <commit>` runs **one review turn** through pi-durable (`MemoryStorage`). It uses read-only tools (`read_file`, `grep` via `git show`/`git grep`, realpath-contained) plus `report_findings` (pi-schema `parameters`, `control.terminate`).

Test input: commit `c67c433` from `let-him-cook` ("Create Recipe details page": 14 files, +236/-37, a 12.5 KB diff).

| | Codex (`openai-codex/gpt-6.1-sol`, medium) | Claude (`claude-code/claude-sonnet-5`, medium) |
|---|---|---|
| Status | done | done (2 runs) |
| Wall time | **17 s** | 50–60 s |
| Tool calls (ours) | 5 | 6 (both runs) |
| Findings | 3, all real (wrong nav target, unencoded URL name, null recipe crash) | 3 in one run, 4 in the other. The same 3 core issues plus a 404-handling note |
| Tokens | in 6.1k + cache-read 4.0k, out 0.5k: **10.6k total** | in 12, cache-read 50k, cache-write 13k, out 7.6k (5.6k reasoning): **70.7k total** |
| List-price equivalent | $0.017 | $0.138 |
| `claude` CLI spawns | – | **8** in run 1 (7 generation turns + discovery/status); **5** in run 2 (4 turns) |

## Conclusions
- **Codex is the right primary.** It was about 3× faster and used about 7× fewer tokens for the same findings.
- **pi-claude-code works as a provider inside pi-durable**, as long as it is **compiled** (Node won't strip types under `node_modules`). We vendor the source pinned at `d5b5e04` into `vendor/pi-claude-code/src`, build it with `tsc` to `dist/`, and copy `inert-mcp.mjs`. It spawned **one `claude -p` per model turn**, as expected from its architecture notes. That's about 1 s of overhead per spawn and a full replay of history (which is cached, hence the cache-read of 50k). Concurrency for this provider should stay low (2).
- Claude's "1h cache write" shows the relay writes 1-hour cache entries. That helps the later turns of a review, and maybe the lead conversation.
- **Credential store**: `FileCredentialStore` (`src/models/credential-store.ts`): atomic temp+fsync+rename writes, 0600 permissions, an O_EXCL lock file with stale takeover for cross-process exclusion, and a per-process promise chain. pi-ai refreshed Codex OAuth through it without trouble. In the spike we copy `~/.pi/agent/auth.json` and **never write back** to the user's own file.
- Cost accounting: `UsageDoc` per conversation gives tokens and list-price cost per model, including cache reads and writes. That's enough for the per-review cost line in the summary. Subscription usage is labelled "list-price equivalent".
- **Not measured**: quota consumption as a percentage of the plan. Neither provider exposes it through pi-ai yet. pi-claude-code attaches a `claude-code.rate-limit` diagnostic, so we surface that in M2 logs.
