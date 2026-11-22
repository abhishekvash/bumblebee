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
import { serveLogin } from "./admin/login.ts";
import { acquireInstanceLock, serveAdmin } from "./admin/socket.ts";
import { createAtlasHttpApp } from "./atlas/mcp.ts";
import { AtlasQueryService } from "./atlas/query.ts";
import { AtlasStore } from "./atlas/store.ts";
import { type ProviderId, SERVER_DEFAULTS } from "./config/constants.ts";
import { type Config, requireGitHub } from "./config/env.ts";
import { errorMessage } from "./core/errors.ts";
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

export async function startServer(config: Config): Promise<void> {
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
	let harnessRef: Harness | undefined;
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
	const harness = await openHarness(await openNodeSqliteStorage(config.paths.db), models);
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
	setReconcileHooks({
		pass: async () => {
			// maintenance below runs even when the GitHub listing fails (prune and the OSV refresh need no GitHub)
			await reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e), { atlasStore }).catch(
				(e: unknown) => log.warn({ err: errorMessage(e) }, "reconcile pass failed"),
			);
			// scheduled maintenance: worktrees left by reviews that failed before saving `prepared`, stale OSV DB
			// (7 days: far longer than any live or sleeping review keeps its worktree)
			const removed = await workspace.prune(SERVER_DEFAULTS.worktreeMaxAgeMs).catch((e: unknown): string[] => {
				log.warn({ err: errorMessage(e) }, "worktree prune failed");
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
			};
		},
		"refresh-osv": async () => refreshOsv(),
		reconcile: async () =>
			reconcilePass(harness, app, settings, (e) => runEffect(app, harness, ctx, e), { atlasStore }),
	});
	const login = serveLogin(config.paths.loginSocket, models, LOGIN_PROVIDERS, (p) => admission.authorized(p));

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
	const server = serve({ fetch: http.fetch, port: config.BB_PORT, hostname: config.BB_HOST }, (info) =>
		log.info({ port: info.port, paused: settings.paused }, "bumblebee listening"),
	);
	// The ingress reuses idle upstream connections (Caddy: `keepalive 60s` in deploy/Caddyfile; cloudflared: 90s by
	// default). Node must keep them open longer than either, or the proxy can send a webhook POST on a socket Node just
	// closed and answer GitHub with a 502 (POSTs aren't retried).
	if (server instanceof HttpServer) {
		server.keepAliveTimeout = SERVER_DEFAULTS.keepAliveTimeoutMs;
		server.headersTimeout = SERVER_DEFAULTS.headersTimeoutMs;
	}

	let mcpServer: ReturnType<typeof serve> | undefined;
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
					throw new Error(`Repository "${repo}" is not installed on this Bumblebee instance.`);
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
		if (mcpServer instanceof HttpServer) {
			mcpServer.keepAliveTimeout = SERVER_DEFAULTS.keepAliveTimeoutMs;
			mcpServer.headersTimeout = SERVER_DEFAULTS.headersTimeoutMs;
		}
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
		const drain = Promise.all([
			closed(server),
			...(mcpServer ? [closed(mcpServer)] : []),
			closed(admin),
			closed(login),
		]);
		const deadline = new Promise<void>((r) => setTimeout(r, SERVER_DEFAULTS.shutdownDrainMs).unref());
		await Promise.race([drain, deadline]);
		if (server instanceof HttpServer) server.closeAllConnections();
		if (mcpServer instanceof HttpServer) mcpServer.closeAllConnections();
		await harness.close(ctx).catch((e: unknown) => log.warn({ err: errorMessage(e) }, "harness close failed"));
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}
