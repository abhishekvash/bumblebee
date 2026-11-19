/** Bumblebee server entry point. */
import { loadConfig } from "./config/env.ts";
import { log } from "./log.ts";
import { startServer } from "./server.ts";

startServer(loadConfig()).catch((e: unknown) => {
	log.fatal({ err: e instanceof Error ? e.message : String(e) }, "startup failed");
	process.exit(1);
});
