/**
 * First import of `src/cli.ts`: runs before anything else is loaded. Loads `.env.local` / `.env` from Bumblebee's
 * root (without overriding shell env), and routes logs off stdout for `review`, `tui`, and bare interactive TTY runs
 * before `src/log.ts` initializes.
 */
import { loadDotEnvFiles, routeLogsToStderr } from "./config/env.ts";

loadDotEnvFiles();
const cmd = process.argv[2];
const isTui = cmd === "tui" || (cmd === undefined && Boolean(process.stdin.isTTY && process.stdout.isTTY));
if (cmd === "review" || isTui) routeLogsToStderr();
