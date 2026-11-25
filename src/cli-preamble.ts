/**
 * First import of `src/cli.ts`: runs before anything else is loaded. `bumblebee review` prints its report on stdout,
 * so its logs must go to stderr, which `src/log.ts` decides when it is first imported.
 */
import { routeLogsToStderr } from "./config/env.ts";

if (process.argv[2] === "review") routeLogsToStderr();
