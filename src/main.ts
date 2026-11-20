/** Bumblebee server entry point. */
import { loadConfig } from "./config/env.ts";
import { log } from "./log.ts";
import { startServer } from "./server.ts";

// config loads inside the handled chain, so a bad env value or unreadable secret file reports like any startup error
Promise.resolve()
	.then(() => startServer(loadConfig()))
	.catch((e: unknown) => {
		log.fatal({ err: e instanceof Error ? e.message : String(e) }, "startup failed");
		process.exit(1);
	});
