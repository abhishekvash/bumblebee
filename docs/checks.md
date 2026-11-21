# Focused checks (`.bumblebee/checks/*.md`)

Each file is one check: YAML frontmatter plus instructions. Checks load from the PR's **base** branch, so a PR can't weaken them.

```md
---
name: no-raw-sql-in-handlers      # required, unique
paths: ["src/api/**/*.ts"]       # required: runs only when changed files match
severity: high                   # severity of its findings (critical|high|medium|low)
model: fast                      # fast (default): Sol, the focused-check tier | deep: Opus, the main review model
blocking: false                  # only deterministic checks (rule + llm: false) can block
rule: ./rules/no-raw-sql.yml     # optional ast-grep rule (path relative to .bumblebee/checks/)
llm: true                        # with `rule`: false = ast-grep hits ARE the findings; true = the LLM confirms each hit
---
Flag any handler that builds SQL by string concatenation or template literals…
```

Three modes:
1. **LLM only** (no `rule`): a reviewer on the check's `model` tier checks only this rule on the matching files. Advisory.
2. **ast-grep + LLM** (`rule`, `llm: true`): structural matches are confirmed or rejected by the LLM. Advisory. The LLM
   reads only the parts of the PR that hold a match; a matching file with no match was still re-read, by ast-grep.
3. **Deterministic** (`rule`, `llm: false`): every ast-grep hit is a finding. With `blocking: true` it **fails the check**
   like a security scanner (waivable with `@bumblebee waive`).

Example ast-grep rule (`.bumblebee/checks/rules/no-console-log.yml`):
```yaml
id: no-console-log
language: TypeScript
message: Use the logger instead of console.log
rule:
  pattern: console.log($$$ARGS)
```

What an LLM check reads: the PR's review plan (see `docs/setup.md`, "Review size and cost"). The changed sections of the
check's matching files are packed into as few conversations as fit the prompt budget, so a check that matches one small
file in each part of a big PR is one conversation, not one per part. Generated, lock and build files are not read by a
broad check (`paths: ["**/*"]`), like every other reviewer; a check whose matching files are *all* generated or lock
files (a check aimed at `pnpm-lock.yaml`, say) does read them. Files in `exclude` are never read.
