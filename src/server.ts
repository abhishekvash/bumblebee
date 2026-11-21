/**
 * Boot: services → Harness (all task kinds registered) → repair → reconciler task → HTTP + admin sockets.
 */
import { mkdirSync, statSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveLogin } from "./admin/login.ts";
import { acquireInstanceLock, serveAdmin } from "./admin/socket.ts";
import { type Config, requireGitHub } from "./config/env.ts";
import { INBOX_TTL_MS } from "./durable/docs.ts";
import { openHarness } from "./durable/harness.ts";
import { type RouteSettings, repair } from "./durable/router.ts";
import { ReconcileTask, setReconcileHooks } from "./durable/tasks/reconcile.ts";
import { Workspace } from "./git/workspace.ts";
import { GitHubApp } from "./github/app.ts";
import { reconcilePass } from "./github/reconcile.ts";
import { mountWebhooks, runEffect } from "./github/webhooks.ts";
import { log } from "./log.ts";
import { Admission } from "./models/admission.ts";
import { createBumblebeeModels, LOGIN_PROVIDERS } from "./models/index.ts";
import { ROOT, setServices } from "./runtime.ts";
import { ADVISORY_SCANNERS } from "./scanners/advisory.ts";
import { refreshOsvDb } from "./scanners/osv.ts";
import { binResolver, type ScannerSettings } from "./scanners/registry.ts";
import { prepareDataDir, runasHelper, selfCheck } from "./tooluser.ts";

function scannerSettings(config: Config, toolsDir?: string): ScannerSettings {
	return {
		...(toolsDir ? { toolsDir } : {}),
		osvDbDir: join(config.BB_DATA_DIR, "osv-db"),
		osvMaxDbAgeMs: 48 * 3600_000,
		opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
		extra: ADVISORY_SCANNERS,
	};
}

/** Refresh the OSV offline DB when it is older than this (scans fail closed at 48 h). */
const OSV_REFRESH_AFTER_MS = 12 * 3600_000;
const SHUTDOWN_DRAIN_MS = 10_000;
const WORKTREE_MAX_AGE_MS = 7 * 24 * 3600_000;

/** OCR's home (config, login, sessions) when configured: written by OCR running as the tool user. */
const ocrHome = () => (process.env.BB_OCR_HOME ? [process.env.BB_OCR_HOME] : []);

export async function startServer(config: Config): Promise<void> {
	mkdirSync(config.BB_DATA_DIR, { recursive: true });
	// one server per data directory: pi-durable has no cross-process locking, and the socket helpers unlink live paths
	// a new name: an older version left a PID file at `server.lock`, which isn't a SQLite file
	acquireInstanceLock(join(config.BB_DATA_DIR, "run", "server.lock.db"));
	for (const dir of [
		config.BB_DATA_DIR,
		config.paths.mirrors,
		config.paths.worktrees,
		config.paths.index,
		config.paths.atlas,
	])
		mkdirSync(dir, { recursive: true });
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });
	// with a tool user: umask, ownership and modes so tools can read checkouts but nothing private (src/tooluser.ts)
	const toolDirs = {
		readable: [config.paths.mirrors, config.paths.worktrees],
		writable: [join(config.BB_DATA_DIR, "osv-db"), join(config.BB_DATA_DIR, "jev-cache"), ...ocrHome()],
	};
	prepareDataDir(config.BB_DATA_DIR, {
		db: config.paths.db,
		private: [config.paths.auth, join(config.BB_DATA_DIR, "run"), config.paths.index, config.paths.atlas],
		...toolDirs,
	});
	await selfCheck({
		secret: [
			config.paths.auth,
			config.paths.credentials,
			config.paths.db,
			config.paths.index,
			...[
				process.env.GITHUB_PRIVATE_KEY_FILE,
				process.env.GITHUB_WEBHOOK_SECRET_FILE,
				process.env.TYPESAFE_API_KEY_FILE,
			].filter((f): f is string => !!f),
		],
		...toolDirs,
	});
	if (runasHelper()) log.info({ helper: runasHelper() }, "tools run as the tool user");
	const gh = requireGitHub(config);
	const app = new GitHubApp(gh);
	const models = await createBumblebeeModels(config);
	const admission = new Admission(models);
	const settings: RouteSettings & { debounceMs: number } = {
		maxReviews: config.BB_MAX_REVIEWS,
		paused: !!config.BB_PAUSED,
		debounceMs: config.BB_DEBOUNCE_MS,
	};
	const toolsDir = process.env.BB_TOOLS_DIR;
	const workspace = new Workspace(config.paths.mirrors, config.paths.worktrees);
	setServices({
		config,
		log,
		models,
		admission,
		workspace,
		scanners: scannerSettings(config, toolsDir),
		github: (id) => app.installation(id),
		botLogin: config.BB_BOT_LOGIN,
		settings,
	});
	const harness = await openHarness(await openNodeSqliteStorage(config.paths.db), models);

	// repair before scheduling: free dead slots, re-abort superseded, prune inbox
	const rep = await repair(harness, settings, ctx, INBOX_TTL_MS);
	if (rep.freed.length || rep.reAborted.length) log.warn(rep, "repaired on boot");
	if (!settings.paused) harness.resume();

	// durable reconciler (single instance)
	const osv = {
		bin: binResolver(toolsDir)("osv-scanner"),
		dbDir: join(config.BB_DATA_DIR, "osv-db"),
		probe: join(ROOT, "rules/osv-probe"),
	};
	let osvRefreshing: Promise<{ ok: boolean; detail: string }> | undefined;
	const refreshOsv = () => {
		osvRefreshing ??= refreshOsvDb(osv.bin, osv.dbDir, osv.probe).finally(() => {
			osvRefreshing = undefined;
		});
		return osvRefreshing;
	};
	setReconcileHooks({
		pass: async () => {
			// maintenance below runs even when the GitHub listing fails (prune and the OSV refresh need no GitHub)
			await reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e)).catch((e: Error) =>
				log.warn({ err: e.message }, "reconcile pass failed"),
			);
			// scheduled maintenance: worktrees left by reviews that failed before saving `prepared`, stale OSV DB
			// (7 days: far longer than any live or sleeping review keeps its worktree)
			const removed = await workspace.prune(WORKTREE_MAX_AGE_MS).catch((e: Error) => {
				log.warn({ err: e.message }, "worktree prune failed");
				return [] as string[];
			});
			if (removed.length) log.info({ removed: removed.length }, "pruned old worktrees");
			// the stamp lives in the published snapshot (`current/`); a pre-snapshot DB has it at the top level
			const stamp = (() => {
				for (const f of [join(osv.dbDir, "current", ".bb-refreshed"), join(osv.dbDir, ".bb-refreshed")]) {
					try {
						return statSync(f).mtimeMs;
					} catch {}
				}
				return 0;
			})();
			if (Date.now() - stamp > OSV_REFRESH_AFTER_MS) {
				const r = await refreshOsv().catch((e: Error) => ({ ok: false, detail: e.message }));
				if (r.ok) log.info("osv db refreshed");
				else log.warn({ detail: r.detail.slice(0, 500) }, "osv db refresh failed");
			}
		},
		everyMs: () => config.BB_RECONCILE_MS,
	});
	const inspection = await harness.inspect(ctx);
	if (!inspection.tasks.some((t) => t.record.kind === "bb.reconcile")) {
		const root = await harness.root(ctx);
		await root.commit(
			(tx) =>
				tx.createTask(ReconcileTask, { everyMs: config.BB_RECONCILE_MS }, { ownership: { kind: "conversation" } }),
			ctx,
		);
	}

	const admin = serveAdmin(config.paths.adminSocket, {
		status: async () => {
			const insp = await harness.inspect(ctx);
			const providers = await Promise.all(
				["openai-codex", "claude-code", "openai", "anthropic"].map(async (id) => ({
					id,
					configured: (await models.checkAuth(id).catch(() => undefined)) !== undefined,
				})),
			);
			const kinds: Record<string, number> = {};
			for (const t of insp.tasks) kinds[t.record.kind] = (kinds[t.record.kind] ?? 0) + 1;
			return {
				paused: settings.paused,
				scheduling: insp.scheduling,
				liveTasks: kinds,
				providers,
				admission: admission.snapshot(),
			};
		},
		"refresh-osv": async () => refreshOsv(),
		reconcile: async () => reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e)),
	});
	const login = serveLogin(
		config.paths.adminSocket.replace(/admin\.sock$/, "login.sock"),
		models,
		LOGIN_PROVIDERS,
		(p) => admission.authorized(p),
	);

	const http = new Hono();
	http.get("/healthz", async (c) => {
		const insp = await harness.inspect(ctx).catch(() => undefined);
		const ok = !!insp && insp.scheduling !== "closing";
		return c.json({ ok, paused: settings.paused }, ok ? 200 : 503);
	});
	mountWebhooks(http, {
		app,
		harness,
		settings: () => settings,
		mention: config.BB_COMMAND,
		botLogin: config.BB_BOT_LOGIN,
		log,
		context: ctx,
	});
	const server = serve({ fetch: http.fetch, port: config.BB_PORT, hostname: config.BB_HOST }, (info) =>
		log.info({ port: info.port, paused: settings.paused }, "bumblebee listening"),
	);
	// The ingress reuses idle upstream connections (Caddy: `keepalive 60s` in deploy/Caddyfile; cloudflared: 90s by
	// default). Node must keep them open longer than either, or the proxy can send a webhook POST on a socket Node just
	// closed and answer GitHub with a 502 (POSTs aren't retried).
	if (server instanceof HttpServer) {
		server.keepAliveTimeout = 100_000;
		server.headersTimeout = 101_000;
	}

	let stopping = false;
	const shutdown = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		log.info({ signal }, "shutting down");
		// stop accepting, let in-flight requests finish (bounded), then close storage
		const closed = (s: { close(cb: (err?: Error) => void): unknown }) =>
			new Promise<void>((r) => {
				s.close(() => r());
			});
		const drain = Promise.all([closed(server), closed(admin), closed(login)]);
		const deadline = new Promise<void>((r) => setTimeout(r, SHUTDOWN_DRAIN_MS).unref());
		await Promise.race([drain, deadline]);
		(server as { closeAllConnections?: () => void }).closeAllConnections?.();
		await harness.close(ctx).catch((e: Error) => log.warn({ err: e.message }, "harness close failed"));
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}
