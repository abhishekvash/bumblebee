/** Bumblebee server entry point. */
import { ZodError } from "zod";
import { loadConfig, loadDotEnvFiles } from "./config/env.ts";
import { serializeError } from "./core/errors.ts";
import { log } from "./log.ts";
import { captureError, closeSentry } from "./sentry.ts";
import { startServer } from "./server.ts";

// config loads inside the handled chain, so a bad env value or unreadable secret file reports like any startup error
Promise.resolve()
	.then(() => {
		loadDotEnvFiles();
		return startServer(loadConfig());
	})
	.catch(async (e: unknown) => {
		log.fatal({ err: serializeError(e) }, "startup failed");
		if (!(e instanceof ZodError)) {
			captureError(e, { component: "startup", level: "fatal" });
		}
		await closeSentry();
		process.exit(1);
	});
