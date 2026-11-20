/**
 * Boot: services → Harness (all task kinds registered) → repair → reconciler task → HTTP + admin sockets.
 */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, type Storage, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveLogin } from "./admin/login.ts";
import { serveAdmin } from "./admin/socket.ts";
import { REVIEWER_CODEMODE } from "./agents/codemode.ts";
import { ConsolidateTools } from "./agents/consolidate.ts";
import { HuntTools } from "./agents/hunt.ts";
import { ReviewerTools } from "./agents/tools.ts";
import { VerifyTools } from "./agents/verify.ts";
import { DesignTools } from "./checks/design/task.ts";
import { type Config, requireGitHub } from "./config/env.ts";
import { CatalogDoc, INBOX_TTL_MS, PrStateDoc, parsePrKey, prKey } from "./durable/docs.ts";
import { applyAborts, type RouteSettings, repair, route } from "./durable/router.ts";
import { ReconcileTask, setReconcileHooks } from "./durable/tasks/reconcile.ts";
import { ReplyTask, ReviewTask } from "./durable/tasks/registry.ts";
import { ReplyTools } from "./durable/tasks/reply-tools.ts";
import { Workspace } from "./git/workspace.ts";
import { GitHubApp } from "./github/app.ts";
import type { GitHubPort } from "./github/client.ts";
import { isBotUser, type PrSnapshot } from "./github/events.ts";
import { mountWebhooks } from "./github/webhooks.ts";
import { log } from "./log.ts";
import { Admission } from "./models/admission.ts";
import { createBumblebeeModels, LOGIN_PROVIDERS } from "./models/index.ts";
import { setServices } from "./runtime.ts";
import { ADVISORY_SCANNERS } from "./scanners/advisory.ts";
import { refreshOsvDb } from "./scanners/osv.ts";
import { binResolver, type ScannerSettings } from "./scanners/registry.ts";

export { ROOT } from "./runtime.ts";

import { ROOT } from "./runtime.ts";

export function scannerSettings(config: Config, toolsDir?: string): ScannerSettings {
	return {
		...(toolsDir ? { toolsDir } : {}),
		osvDbDir: join(config.BB_DATA_DIR, "osv-db"),
		osvMaxDbAgeMs: 48 * 3600_000,
		opengrepRules: [join(ROOT, "rules/opengrep/bumblebee-blocking.yml")],
		extra: ADVISORY_SCANNERS,
	};
}

export const ALL_TASKS = [ReviewTask, ReplyTask, ReconcileTask];

export async function openHarness(
	storage: Storage,
	models: Awaited<ReturnType<typeof createBumblebeeModels>>,
): Promise<Harness> {
	const registry = createRegistry();
	registry.install(defineExtension({ name: "bb.tasks", tasks: ALL_TASKS }));
	// tool extensions are selected per conversation by name and resolved against this registry
	registry.install(ReviewerTools);
	registry.install(REVIEWER_CODEMODE);
	registry.install(ReplyTools);
	registry.install(DesignTools);
	registry.install(VerifyTools);
	registry.install(HuntTools);
	registry.install(ConsolidateTools);
	return Harness.open(
		storage,
		{
			models,
			registry,
			onReport: (r) =>
				log.warn({ kind: r.kind, err: String((r as { error?: unknown }).error ?? "").slice(0, 300) }, "durable report"),
		},
		ctx,
	);
}

export async function startServer(config: Config): Promise<void> {
	for (const dir of [
		config.BB_DATA_DIR,
		config.paths.mirrors,
		config.paths.worktrees,
		config.paths.index,
		config.paths.atlas,
	])
		mkdirSync(dir, { recursive: true });
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });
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
	setServices({
		config,
		log,
		models,
		admission,
		workspace: new Workspace(config.paths.mirrors, config.paths.worktrees),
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
	setReconcileHooks({
		pass: async () => {
			await reconcilePass(harness, app, settings);
		},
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
		"refresh-osv": async () =>
			refreshOsvDb(
				binResolver(toolsDir)("osv-scanner"),
				join(config.BB_DATA_DIR, "osv-db"),
				join(ROOT, "rules/osv-probe"),
			),
		reconcile: async () => {
			await reconcilePass(harness, app, settings);
			return { ok: true };
		},
	});
	const login = serveLogin(config.paths.adminSocket.replace(/admin\.sock$/, "login.sock"), models, LOGIN_PROVIDERS);

	const http = new Hono();
	http.get("/healthz", async (c) => {
		const insp = await harness.inspect(ctx).catch(() => undefined);
		return c.json({ ok: !!insp && insp.scheduling !== "closing", paused: settings.paused }, insp ? 200 : 503);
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

	const shutdown = async (signal: string) => {
		log.info({ signal }, "shutting down");
		server.close();
		admin.close();
		login.close();
		await harness.close(ctx);
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}

/** One reconcile pass: repair, then resync every repo the App can see against open PRs on GitHub. */
export async function reconcilePass(
	harness: Harness,
	app: GitHubApp,
	settings: RouteSettings,
): Promise<{ synced: number }> {
	await repair(harness, settings, ctx, INBOX_TTL_MS);
	let synced = 0;
	const catalog = await harness.snapshot(CatalogDoc, ctx);
	const installations = await app.installations();
	for (const inst of installations) {
		const port: GitHubPort = app.installation(inst.id);
		const repos = await app.installationRepos(inst.id);
		for (const r of repos) {
			const pulls = await port.listOpenPulls(r.owner, r.repo).catch(() => []);
			const open = new Set<string>();
			for (const p of pulls) {
				const key = prKey(r.owner, r.repo, p.number);
				open.add(key);
				const st = await harness.snapshot(PrStateDoc, key, ctx);
				if (st && st.headSha === p.headSha && !st.closed && st.draft === p.draft) continue;
				const snap: PrSnapshot = {
					installationId: inst.id,
					pr: key,
					owner: r.owner,
					repo: r.repo,
					number: p.number,
					headSha: p.headSha,
					baseSha: p.baseSha,
					baseRef: p.baseRef,
					author: p.author,
					authorIsBot: isBotUser({ login: p.author, type: p.authorType }),
					draft: p.draft,
					title: p.title,
					body: p.body,
				};
				const action = p.draft ? "draft" : st ? "push" : "opened";
				const out = await route(
					harness,
					`reconcile:${key}:${p.headSha}:${p.draft ? "d" : "r"}`,
					{ type: "pr", action, snap },
					settings,
					ctx,
				);
				await applyAborts(harness, out.abort, ctx);
				if (!out.duplicate) synced++;
			}
			// PRs we think are open but GitHub doesn't list → fetch and close
			for (const key of Object.keys(catalog?.prs ?? {})) {
				if (!key.startsWith(`${r.owner}/${r.repo}#`) || open.has(key) || !catalog!.prs[key]!.open) continue;
				const { number } = parsePrKey(key);
				const p = await port.pull(r.owner, r.repo, number).catch(() => undefined);
				if (!p || p.state !== "closed") continue;
				const snap: PrSnapshot = {
					installationId: inst.id,
					pr: key,
					owner: r.owner,
					repo: r.repo,
					number,
					headSha: p.headSha,
					baseSha: p.baseSha,
					baseRef: p.baseRef,
					author: p.author,
					authorIsBot: false,
					draft: p.draft,
					title: p.title,
					body: p.body,
				};
				const out = await route(
					harness,
					`reconcile:${key}:closed`,
					{ type: "closed", snap, merged: p.merged, mergeSha: null },
					settings,
					ctx,
				);
				await applyAborts(harness, out.abort, ctx);
				synced++;
			}
		}
	}
	return { synced };
}

export type { TaskId };
