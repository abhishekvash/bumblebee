# Bumblebee

AI code review that runs on your own machine (`bumblebee review`) or as a GitHub App. See [README.md](README.md).

## When the user asks you to set up or install Bumblebee

You run the commands and ask the questions in chat. The user does the sign-ins and handles secrets. Don't run plain
`./setup` or `bumblebee setup`: without a flag they ask questions in a terminal.

1. **Check the tools.** You need macOS or Linux, `git`, Node.js 24+, `pnpm` and ripgrep (`rg`). Ask before installing
   anything that's missing. Keep this checkout somewhere permanent: the `bumblebee` command runs from it.
2. **Install.** Run `./setup --yes` with a long timeout. It downloads about 600 MB: dependencies, security scanners and
   a vulnerability database. If your shell is sandboxed, run it outside: it needs the network and writes to
   `~/.local`, `~/.config/bumblebee`, `~/.claude/skills` and `~/.agents/skills`. "Not ready yet" about sign-ins or
   models is normal at this point.
3. **See what's available.** Run `~/.local/bin/bumblebee setup --list`. It prints subscriptions, models and stages.
4. **Ask the user, in one message:**
   - Which subscriptions to review with: Claude, ChatGPT, Antigravity. One is enough. Two or more is better, because
     different models check each other. Suggest the ones that are signed in.
   - Whether the recommended model for each stage is fine. Show the stages as a short table: what each does and its
     model. Most people should accept them.
5. **Sign in.** For each chosen subscription with `signedIn: false`, ask the user to run its `signIn` command in their
   own terminal (use `~/.local/bin/bumblebee` if `bumblebee` isn't on their PATH yet). Wait until they say it's done.
   ChatGPT needs this even if they already use Codex.
6. **Save the choices.** This also sends one short message to each model to prove it works:

   ```sh
   ~/.local/bin/bumblebee setup --use claude,chatgpt
   # only for stages the user wants to change:
   ~/.local/bin/bumblebee setup --stage editor=claude/claude-sonnet-5-6@medium
   ```

   Before a choice is saved, `--list` shows the models for someone with all three subscriptions. `--use` prints the real
   ones, so show the user that table if it differs from what they agreed to. List the preferred subscription first. Exit code 0 means ready. Otherwise fix what it reports, and run it again.
7. **Offer the Gemini key** if `geminiKey` is false. It's optional: it lets the design review find similar code elsewhere
   in the codebase, and Google bills it separately. The user creates one at https://aistudio.google.com/apikey and adds
   it themselves, by running `bumblebee setup` in their terminal or adding `GEMINI_API_KEY=...` to the `files.env` path.
   Never ask for the key in chat, and don't read that file.
8. **Fix the PATH** if setup says `~/.local/bin` isn't on it: offer to add the line it prints to their shell profile.
9. **Finish.** Tell them to start a new agent session, so it loads the `bumblebee-review` skill, and then say "run
   bumblebee review" in any repository. `bumblebee update` gets new versions.

To change something later, repeat steps 3 to 6. `--stage <stage>=recommended` undoes a pick.

## When you change this codebase

- Run `pnpm check` (types, lint, format) and `pnpm test`. `pnpm format` fixes formatting.
- Only `src/config/env.ts` reads `process.env`.
- Scanner versions and checksums live in both `Dockerfile` and `src/local/scanner-install.ts`. Change them together.
