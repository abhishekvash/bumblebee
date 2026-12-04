/**
 * First import of `src/cli.ts`: runs before anything else is loaded. Loads `.env.local` / `.env` from Bumblebee's
 * root (without overriding shell env), and routes `bumblebee review` logs to stderr before `src/log.ts` initializes.
 */
import { loadDotEnvFiles, routeLogsToStderr } from "./config/env.ts";

loadDotEnvFiles();
if (process.argv[2] === "review") routeLogsToStderr();
