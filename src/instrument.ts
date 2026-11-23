/**
 * Early ESM preload (`node --import ./src/instrument.ts src/main.ts`).
 * Initializes Sentry before `pino` or application modules load so diagnostics-channel integrations attach cleanly.
 */
import { initialSentryConfig } from "./config/env.ts";
import { initSentry } from "./sentry.ts";

initSentry(initialSentryConfig());
