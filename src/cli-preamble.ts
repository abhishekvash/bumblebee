/**
 * First import of `src/cli.ts`: runs before anything else is loaded. Loads the user's `~/.config/bumblebee/env`, then
 * `.env.local` / `.env` from Bumblebee's root (none override the shell env), and routes logs off stdout for `review`, `tui`, and bare interactive TTY runs
 * before `src/log.ts` initializes.
 */
import { loadDotEnvFiles, loadUserEnvFile, routeLogsToStderr } from "./config/env.ts";

loadUserEnvFile();
loadDotEnvFiles();
const cmd = process.argv[2];
const isTui = cmd === "tui" || (cmd === undefined && Boolean(process.stdin.isTTY && process.stdout.isTTY));
if (cmd === "review" || isTui) routeLogsToStderr();
