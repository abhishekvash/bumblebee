/**
 * Bumblebee server: config → models → Harness → admin socket → HTTP (webhooks + healthz) → resume().
 * M1 wires the webhook router (step 6); this entry point already owns the lifecycle.
 */
import { mkdirSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveLogin } from "./admin/login.ts";
import { serveAdmin } from "./admin/socket.ts";
import { loadConfig } from "./config/env.ts";
import { log } from "./log.ts";
import { createBumblebeeModels, LOGIN_PROVIDERS } from "./models/index.ts";

const config = loadConfig();
for (const dir of [
	config.BB_DATA_DIR,
	config.paths.mirrors,
	config.paths.worktrees,
	config.paths.index,
	config.paths.atlas,
]) {
	mkdirSync(dir, { recursive: true });
}
mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });

const models = await createBumblebeeModels(config);
const registry = createRegistry();
const harness = await Harness.open(
	await openNodeSqliteStorage(config.paths.db),
	{
		models,
		registry,
		onReport: (report) => log.warn({ kind: report.kind }, "durable report"),
	},
	ctx,
);
if (!config.BB_PAUSED) harness.resume();

const admin = serveAdmin(config.paths.adminSocket, {
	status: async () => {
		const inspection = await harness.inspect(ctx);
		const providers = await Promise.all(
			["openai-codex", "claude-code", "openai", "anthropic"].map(async (id) => ({
				id,
				configured: (await models.checkAuth(id).catch(() => undefined)) !== undefined,
			})),
		);
		return {
			paused: config.BB_PAUSED,
			scheduling: inspection.scheduling,
			liveTasks: inspection.tasks.length,
			providers,
		};
	},
	providers: async () => LOGIN_PROVIDERS,
});

const login = serveLogin(config.paths.adminSocket.replace(/admin\.sock$/, "login.sock"), models, LOGIN_PROVIDERS);

const app = new Hono();
app.get("/healthz", (c) => c.json({ ok: true }));
const http = serve({ fetch: app.fetch, port: config.BB_PORT, hostname: config.BB_HOST }, (info) =>
	log.info({ port: info.port, paused: config.BB_PAUSED }, "bumblebee listening"),
);

async function shutdown(signal: string): Promise<void> {
	log.info({ signal }, "shutting down");
	http.close();
	admin.close();
	login.close();
	await harness.close(ctx);
	process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
