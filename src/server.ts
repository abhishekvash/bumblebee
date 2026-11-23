/**
 * Boot: services → Harness (all task kinds registered) → repair → reconciler task → HTTP + admin sockets.
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { serveLogin } from "./admin/login.ts";
import { acquireInstanceLock, serveAdmin } from "./admin/socket.ts";
import { createAtlasHttpApp } from "./atlas/mcp.ts";
import { AtlasQueryService } from "./atlas/query.ts";
import { AtlasStore } from "./atlas/store.ts";
import { type ProviderId, SENTRY_DEFAULTS, SERVER_DEFAULTS } from "./config/constants.ts";
import { type Config, requireGitHub } from "./config/env.ts";
import { AppError, errorCode, errorMessage, NotFoundError, serializeError } from "./core/errors.ts";
import { redactSecrets } from "./core/redact.ts";
import { AtlasRepoDoc, INBOX_TTL_MS } from "./durable/docs.ts";
import { openHarness } from "./durable/harness.ts";
import { type RouteSettings, repair, routeAtlas } from "./durable/router.ts";
import { checkMirrorRepoSha } from "./durable/tasks/atlas-merge.ts";
import { ReconcileTask, setReconcileHooks } from "./durable/tasks/reconcile.ts";
import { Workspace } from "./git/workspace.ts";
import { GitHubApp } from "./github/app.ts";
import { reconcilePass } from "./github/reconcile.ts";
import { mountWebhooks, runEffect } from "./github/webhooks.ts";
import { log } from "./log.ts";
import { Admission } from "./models/admission.ts";
import { buildRoles, createBumblebeeModels, LOGIN_PROVIDERS } from "./models/index.ts";
import { ROOT, setServices } from "./runtime.ts";
import { ADVISORY_SCANNERS } from "./scanners/advisory.ts";
import { refreshOsvDb } from "./scanners/osv.ts";
import { binResolver, type ScannerSettings } from "./scanners/registry.ts";
import { captureDegraded, captureError, clearDegraded, closeSentry, initSentry, sentryStatus } from "./sentry.ts";
import { prepareDataDir, runasHelper, selfCheck } from "./tooluser.ts";

function scannerSettings(config: Config): ScannerSettings {
	return {
		...(config.toolsDir ? { toolsDir: config.toolsDir } : {}),
		osvDbDir: config.paths.osvDb,
		osvMaxDbAgeMs: SERVER_DEFAULTS.osvMaxDbAgeMs,
		opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
		extra: ADVISORY_SCANNERS,
	};
}

function osvDbStatus(dbDir: string): { ready: boolean; ageHours: number | null; stale: boolean } {
	try {
		const mtimeMs = statSync(join(dbDir, "current", ".bb-refreshed")).mtimeMs;
		const ageMs = Math.max(0, Date.now() - mtimeMs);
		return {
			ready: true,
			ageHours: Math.round((ageMs / 3600_000) * 10) / 10,
			stale: ageMs > SERVER_DEFAULTS.osvMaxDbAgeMs,
		};
	} catch {
		return { ready: false, ageHours: null, stale: true };
	}
}

const STATUS_PROVIDERS: readonly ProviderId[] = ["openai-codex", "claude-code", "openai", "anthropic"];
const LISTEN_FATAL_CODES = new Set<string | number>(["EADDRINUSE", "EACCES", "EADDRNOTAVAIL"]);

function safeHttpStatus(status: number): 400 | 403 | 404 | 409 | 500 | 503 {
	if (status === 400 || status === 403 || status === 404 || status === 409 || status === 503) return status;
	return 500;
}

let activeShutdown: ((signal: string, exitCode?: number) => Promise<void>) | undefined;
let processHandlersBound = false;

function bindProcessHandlers(): void {
	if (processHandlersBound) return;
	processHandlersBound = true;
	process.on("SIGTERM", () => void activeShutdown?.("SIGTERM", 0));
	process.on("SIGINT", () => void activeShutdown?.("SIGINT", 0));
	process.on("uncaughtException", (err: unknown) => {
		log.fatal({ err: serializeError(err) }, "uncaught exception");
		captureError(err, { component: "process", level: "fatal", tags: { signal: "uncaughtException" }, force: true });
		void activeShutdown?.("uncaughtException", 1);
	});
	process.on("unhandledRejection", (reason: unknown) => {
		log.fatal({ err: serializeError(reason) }, "unhandled promise rejection");
		captureError(reason, {
			component: "process",
			level: "fatal",
			tags: { signal: "unhandledRejection" },
			force: true,
		});
		void activeShutdown?.("unhandledRejection", 1);
	});
}

export async function startServer(config: Config): Promise<void> {
	if (config.sentry.dsn && !sentryStatus().enabled) {
		initSentry(config.sentry);
		log.warn("sentry initialized after startup (launch with --import ./src/instrument.ts for early pino hooks)");
	}
	if (sentryStatus().enabled) {
		log.info({ sentry: sentryStatus() }, "sentry enabled");
	}

	let harnessRef: Harness | undefined;
	let server: ReturnType<typeof serve> | undefined;
	let mcpServer: ReturnType<typeof serve> | undefined;
	let admin: ReturnType<typeof serveAdmin> | undefined;
	let login: ReturnType<typeof serveLogin> | undefined;
	let stopping = false;
	let finalExitCode = 0;

	const shutdown = async (signal: string, exitCode = 0) => {
		finalExitCode = Math.max(finalExitCode, exitCode);
		// Fatal exits always arm a hard deadline (even if a SIGTERM drain is already running) so a hung
		// harness.close() or SQLite commit can never leave a zombie container.
		if (exitCode !== 0) {
			const hardMs = SERVER_DEFAULTS.shutdownDrainMs + SENTRY_DEFAULTS.flushTimeoutMs + 5_000;
			setTimeout(() => process.exit(finalExitCode), hardMs).unref();
		}
		if (stopping) return;
		stopping = true;
		log.info({ signal, exitCode: finalExitCode }, "shutting down");
		// stop accepting, let in-flight requests finish (bounded), then close storage and flush Sentry
		const closed = (s: { close(cb: (err?: Error) => void): unknown }) =>
			new Promise<void>((r) => {
				s.close(() => r());
			});
		const socketsToClose = [server, mcpServer, admin, login].filter((s): s is NonNullable<typeof s> => s !== undefined);
		if (socketsToClose.length > 0) {
			const drain = Promise.all(socketsToClose.map(closed));
			const deadline = new Promise<void>((r) => setTimeout(r, SERVER_DEFAULTS.shutdownDrainMs).unref());
			await Promise.race([drain, deadline]);
			if (server instanceof HttpServer) server.closeAllConnections();
			if (mcpServer instanceof HttpServer) mcpServer.closeAllConnections();
		}
		if (harnessRef) {
			await harnessRef.close(ctx).catch((e: unknown) => log.warn({ err: serializeError(e) }, "harness close failed"));
		}
		await closeSentry(SENTRY_DEFAULTS.flushTimeoutMs);
		process.exit(finalExitCode);
	};

	const attachServerErrorHandler = (
		srv: { listening?: boolean; on(event: "error", cb: (err: unknown) => void): unknown },
		name: string,
	) => {
		srv.on("error", (err: unknown) => {
			const code = errorCode(err);
			const fatalBind = !srv.listening || (code !== undefined && LISTEN_FATAL_CODES.has(code));
			if (fatalBind) {
				log.fatal({ server: name, err: serializeError(err) }, "server failed to bind/listen");
				captureError(err, {
					component: "server.socket",
					level: "fatal",
					tags: { server: name },
					force: true,
				});
				void shutdown(`listen_failed:${name}`, 1);
				return;
			}
			log.error({ server: name, err: serializeError(err) }, "server socket error");
			captureError(err, { component: "server.socket", tags: { server: name } });
		});
	};

	activeShutdown = shutdown;
	bindProcessHandlers();

	mkdirSync(config.BB_DATA_DIR, { recursive: true });
	// one server per data directory: pi-durable has no cross-process locking, and the socket helpers unlink live paths
	acquireInstanceLock(config.paths.lockDb);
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
	const ocrHome = config.pipeline.ocrHome ? [config.pipeline.ocrHome] : [];
	const toolDirs = {
		readable: [config.paths.mirrors, config.paths.worktrees],
		writable: [config.paths.osvDb, config.paths.jevCache, ...ocrHome],
	};
	prepareDataDir(config.BB_DATA_DIR, {
		db: config.paths.db,
		private: [config.paths.auth, config.paths.run, config.paths.index, config.paths.atlas],
		...toolDirs,
	});
	await selfCheck({
		secret: [
			config.paths.auth,
			config.paths.credentials,
			config.paths.db,
			config.paths.index,
			config.paths.atlas,
			...config.secretFiles,
		],
		...toolDirs,
	});
	if (runasHelper()) log.info({ helper: runasHelper() }, "tools run as the tool user");
	const gh = requireGitHub(config);
	const app = new GitHubApp(gh);
	const models = await createBumblebeeModels(config);
	const roles = buildRoles(config.models);
	const admission = new Admission(models, {
		roles,
		disabledProviders: config.models.disabledProviders,
	});
	const settings: RouteSettings & { debounceMs: number; atlasEnabled: boolean } = {
		maxReviews: config.BB_MAX_REVIEWS,
		paused: config.BB_PAUSED,
		debounceMs: config.BB_DEBOUNCE_MS,
		atlasEnabled: config.atlas.enabled,
	};
	const workspace = new Workspace(config.paths.mirrors, config.paths.worktrees);
	const isRepoOptedOut = async (repo: string): Promise<boolean> => {
		if (!harnessRef) return false;
		const doc = await harnessRef.snapshot(AtlasRepoDoc, repo, ctx).catch(() => undefined);
		return doc?.optedOut === true;
	};
	const atlasStore = new AtlasStore(config.paths.atlas);
	const atlasQuery = new AtlasQueryService(atlasStore, { atlasDir: config.paths.atlas, isRepoOptedOut });
	setServices({
		config,
		log,
		models,
		roles,
		admission,
		workspace,
		scanners: scannerSettings(config),
		github: (id) => app.installation(id),
		botLogin: config.BB_BOT_LOGIN,
		settings,
		atlasStore,
		atlasQuery,
	});
	const harness = await openHarness(await openNodeSqliteStorage(config.paths.db), models, {
		onFatal: (reason) => void shutdown(reason, 1),
	});
	harnessRef = harness;

	// repair before scheduling: free dead slots, re-abort superseded, prune inbox
	const rep = await repair(harness, settings, ctx, INBOX_TTL_MS);
	if (rep.freed.length || rep.reAborted.length) log.warn(rep, "repaired on boot");
	if (!settings.paused) harness.resume();

	// durable reconciler (single instance)
	const osv = {
		bin: binResolver(config.toolsDir)("osv-scanner"),
		dbDir: config.paths.osvDb,
		probe: join(ROOT, "rules/osv-probe"),
	};
	let osvRefreshing: Promise<{ ok: boolean; detail: string }> | undefined;
	const refreshOsv = () => {
		osvRefreshing ??= refreshOsvDb(osv.bin, osv.dbDir, osv.probe).finally(() => {
			osvRefreshing = undefined;
		});
		return osvRefreshing;
	};
	let reconcileBadStreak = 0;
	setReconcileHooks({
		pass: async () => {
			// maintenance below runs even when the GitHub listing fails (prune and the OSV refresh need no GitHub)
			try {
				const res = await reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e), { atlasStore });
				if (res.failed.length > 0) {
					reconcileBadStreak++;
					if (reconcileBadStreak >= SENTRY_DEFAULTS.reconcileAlertThreshold) {
						captureDegraded("reconcile", `reconcile pass partially failed (${reconcileBadStreak} consecutive passes)`, {
							component: "github.reconcile",
							level: "warning",
							extra: { streak: reconcileBadStreak, failed: res.failed.slice(0, 10) },
						});
					}
				} else {
					reconcileBadStreak = 0;
					clearDegraded("reconcile");
				}
			} catch (e: unknown) {
				reconcileBadStreak++;
				log.warn({ err: serializeError(e), streak: reconcileBadStreak }, "reconcile pass failed");
				if (reconcileBadStreak >= SENTRY_DEFAULTS.reconcileAlertThreshold) {
					captureDegraded("reconcile", `reconcile pass failed (${reconcileBadStreak} consecutive passes)`, {
						component: "github.reconcile",
						level: "error",
						extra: { streak: reconcileBadStreak, detail: redactSecrets(errorMessage(e)).slice(0, 300) },
					});
				}
			}
			// scheduled maintenance: worktrees left by reviews that failed before saving `prepared`, stale OSV DB
			// (7 days: far longer than any live or sleeping review keeps its worktree)
			const removed = await workspace.prune(SERVER_DEFAULTS.worktreeMaxAgeMs).catch((e: unknown): string[] => {
				log.warn({ err: serializeError(e) }, "worktree prune failed");
				return [];
			});
			if (removed.length) log.info({ removed: removed.length }, "pruned old worktrees");
			const stamp = (() => {
				try {
					return statSync(join(osv.dbDir, "current", ".bb-refreshed")).mtimeMs;
				} catch {
					return 0;
				}
			})();
			if (Date.now() - stamp > SERVER_DEFAULTS.osvRefreshAfterMs) {
				const r = await refreshOsv().catch((e: unknown) => ({ ok: false, detail: errorMessage(e) }));
				if (r.ok) {
					log.info("osv db refreshed");
					clearDegraded("osv.refresh");
				} else {
					const detail = redactSecrets(r.detail).slice(0, 500);
					log.warn({ detail }, "osv db refresh failed");
					captureDegraded("osv.refresh", "OSV vulnerability database refresh failed", {
						component: "scanners.osv",
						level: "error",
						extra: { detail },
					});
				}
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

	admin = serveAdmin(config.paths.adminSocket, {
		status: async () => {
			const insp = await harness.inspect(ctx);
			const providers = await Promise.all(
				STATUS_PROVIDERS.map(async (id) => ({
					id,
					configured: (await models.checkAuth(id).catch(() => undefined)) !== undefined,
				})),
			);
			const kinds: Record<string, number> = {};
			for (const t of insp.tasks) kinds[t.record.kind] = (kinds[t.record.kind] ?? 0) + 1;
			const ocrHomeDir = config.pipeline.ocrHome ?? null;
			const ocrDir = ocrHomeDir ? join(ocrHomeDir, ".opencodereview") : null;
			const atlasFeatures = config.atlas.enabled ? (await atlasStore.listFeatures().catch(() => [])).length : 0;
			return {
				paused: settings.paused,
				scheduling: insp.scheduling,
				liveTasks: kinds,
				providers,
				admission: admission.snapshot(),
				osvDb: osvDbStatus(osv.dbDir),
				ocr: {
					home: ocrHomeDir,
					apiKeyConfigured: Boolean(config.pipeline.ocrApiKey),
					homeInitialized: Boolean(ocrDir && existsSync(ocrDir)),
					configPresent: Boolean(ocrDir && existsSync(join(ocrDir, "config.json"))),
				},
				keys: {
					openaiEmbeddings: Boolean(config.embed.apiKey),
					typesafe: Boolean(config.TYPESAFE_API_KEY),
				},
				atlas: {
					enabled: config.atlas.enabled,
					mcpEnabled: config.atlas.mcpEnabled,
					features: atlasFeatures,
				},
				sentry: sentryStatus(),
			};
		},
		"refresh-osv": async () => refreshOsv(),
		reconcile: async () =>
			reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e), { atlasStore }),
	});
	attachServerErrorHandler(admin, "admin");
	login = serveLogin(config.paths.loginSocket, models, LOGIN_PROVIDERS, (p) => admission.authorized(p));
	attachServerErrorHandler(login, "login");

	const http = new Hono();
	http.get("/healthz", async (c) => {
		const insp = await harness.inspect(ctx).catch(() => undefined);
		const ok = Boolean(insp) && insp?.scheduling !== "closing";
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
	http.notFound((c) => c.json({ error: "not found" }, 404));
	http.onError((err, c) => {
		if (err instanceof HTTPException) return err.getResponse();
		const delivery = c.req.header("x-github-delivery");
		const event = c.req.header("x-github-event");
		if (err instanceof AppError) {
			if (err.reportToSentry) {
				log.error({ path: c.req.path, method: c.req.method, delivery, event, err: serializeError(err) }, "http error");
				captureError(err, {
					component: "http.webhooks",
					tags: { route: c.req.path, method: c.req.method, delivery, event },
				});
			}
			const status = safeHttpStatus(err.status);
			return c.json({ error: redactSecrets(err.message) }, status);
		}
		log.error(
			{ path: c.req.path, method: c.req.method, delivery, event, err: serializeError(err) },
			"unhandled http error",
		);
		const eventId = captureError(err, {
			component: "http.webhooks",
			tags: { method: c.req.method, event },
			extra: { route: c.req.path, delivery },
		});
		return c.json({ error: "internal server error", ...(eventId ? { eventId } : {}) }, 500);
	});
	server = serve({ fetch: http.fetch, port: config.BB_PORT, hostname: config.BB_HOST }, (info) =>
		log.info({ port: info.port, paused: settings.paused }, "bumblebee listening"),
	);
	attachServerErrorHandler(server, "http");
	// The ingress reuses idle upstream connections (Caddy: `keepalive 60s` in deploy/Caddyfile; cloudflared: 90s by
	// default). Node must keep them open longer than either, or the proxy can send a webhook POST on a socket Node just
	// closed and answer GitHub with a 502 (POSTs aren't retried).
	if (server instanceof HttpServer) {
		server.keepAliveTimeout = SERVER_DEFAULTS.keepAliveTimeoutMs;
		server.headersTimeout = SERVER_DEFAULTS.headersTimeoutMs;
	}

	if (config.atlas.mcpEnabled) {
		const atlasApp = createAtlasHttpApp({
			store: atlasStore,
			query: atlasQuery,
			allowedOrigins: config.atlas.allowedOrigins,
			allowedHosts: config.atlas.allowedHosts,
			...(config.atlas.userHeader ? { userHeader: config.atlas.userHeader } : {}),
			isPaused: () => settings.paused,
			isRepoOptedOut,
			checkRepoSha: async (repo, sha) => {
				const repoDoc = await harness.snapshot(AtlasRepoDoc, repo, ctx).catch(() => undefined);
				return checkMirrorRepoSha(workspace.mirrorPath(repo), sha, {
					lastProcessedSha: repoDoc?.lastProcessedSha ?? null,
					...(repoDoc?.defaultBranch ? { defaultBranch: repoDoc.defaultBranch } : {}),
				});
			},
			triggerRefresh: async (repo) => {
				const [ownerTarget, repoTarget] = repo.split("/");
				let canonicalRepo: string | undefined;
				let installationId: number | undefined;
				let defaultBranch: string | undefined;
				let cloneUrl: string | undefined;
				const installs = await app.installations().catch(() => []);
				for (const inst of installs) {
					const repos = await app.installationRepos(inst.id).catch(() => []);
					const hit = repos.find(
						(r) =>
							r.owner.toLowerCase() === ownerTarget?.toLowerCase() &&
							r.repo.toLowerCase() === repoTarget?.toLowerCase(),
					);
					if (hit) {
						canonicalRepo = `${hit.owner}/${hit.repo}`;
						installationId = inst.id;
						defaultBranch = hit.defaultBranch;
						cloneUrl = hit.cloneUrl ?? `https://github.com/${canonicalRepo}.git`;
						break;
					}
				}
				if (!canonicalRepo || !installationId) {
					throw new NotFoundError(`Repository "${repo}" is not installed on this Bumblebee instance.`);
				}
				const res = await routeAtlas(
					harness,
					undefined,
					{
						kind: "refresh",
						repo: canonicalRepo,
						installationId,
						...(defaultBranch ? { defaultBranch } : {}),
						...(cloneUrl ? { cloneUrl } : {}),
						force: true,
						manual: true,
					},
					settings,
					ctx,
				);
				return {
					queued: res.queued,
					...(res.cooldownUntil !== undefined ? { cooldownUntil: res.cooldownUntil } : {}),
				};
			},
		});
		mcpServer = serve({ fetch: atlasApp.fetch, port: config.atlas.mcpPort, hostname: config.atlas.mcpHost }, (info) =>
			log.info({ host: config.atlas.mcpHost, port: info.port }, "atlas mcp listening"),
		);
		attachServerErrorHandler(mcpServer, "atlas-mcp");
		if (mcpServer instanceof HttpServer) {
			mcpServer.keepAliveTimeout = SERVER_DEFAULTS.keepAliveTimeoutMs;
			mcpServer.headersTimeout = SERVER_DEFAULTS.headersTimeoutMs;
		}
	}
}
