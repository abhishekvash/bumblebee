/**
 * bumblebee CLI. Talks to the running server over unix socket (admin) or HTTP (Atlas MCP/sync), never opening
 * the server's SQLite storage. `review`, `status`, `index`, and `refresh-osv` also work locally when no server
 * is running.
 *
 *   bumblebee review [--base <ref>] [--head <ref>] [--repo <path>] [--no-ai] [--force] [--wait]
 *                    [--format text|md|json] [--out <file>]
 *   bumblebee index [path] [--ref <ref>]
 *   bumblebee status
 *   bumblebee refresh-osv
 *   bumblebee reconcile
 *   bumblebee atlas <validate|push|pull|list|show|refresh|log|revert>
 */
import "./cli-preamble.ts";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callAdmin } from "./admin/socket.ts";
import { readLocalBundle, writeLocalBundle } from "./atlas/bundle.ts";
import { AtlasBundleSchema, type JournalEntry, toAtlasBundle } from "./atlas/schema.ts";
import { ADMIN_DEFAULTS } from "./config/constants.ts";
import { cliAtlasHeaders, cliAtlasUrl, cliPaths, loadLocalConfig } from "./config/env.ts";
import { errorMessage, isRecord } from "./core/errors.ts";
import { redactSecrets } from "./core/redact.ts";

const [command, ...args] = process.argv.slice(2);

function takeFlag(list: readonly string[], name: string): { value?: string; rest: string[] } {
	const rest: string[] = [];
	let value: string | undefined;
	for (let i = 0; i < list.length; i++) {
		const cur = list[i];
		if (cur === name) {
			const next = list[i + 1];
			if (next === undefined || next.startsWith("--")) {
				throw new Error(`missing value for ${name}`);
			}
			value = next;
			i++;
		} else if (cur !== undefined) {
			rest.push(cur);
		}
	}
	return { ...(value !== undefined ? { value } : {}), rest };
}

function hasBoolFlag(list: readonly string[], name: string): { present: boolean; rest: string[] } {
	const rest = list.filter((x) => x !== name);
	return { present: rest.length !== list.length, rest };
}

function requireAtlasUrl(urlFlag?: string): string {
	const u = (urlFlag ?? cliAtlasUrl())?.replace(/\/+$/, "");
	if (!u) {
		throw new Error("Atlas HTTP URL required: pass --url http://<host>:8008 or set BB_ATLAS_URL");
	}
	return u;
}

async function fetchJson(
	url: string,
	init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
	const headers = new Headers({ ...cliAtlasHeaders(), ...init.headers });
	if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
	let res: Response;
	try {
		res = await fetch(url, {
			...(init.method !== undefined ? { method: init.method } : {}),
			...(init.body !== undefined ? { body: init.body } : {}),
			headers,
			signal: AbortSignal.timeout(30_000),
		});
	} catch (e: unknown) {
		const isTimeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
		const detail = isTimeout ? "timed out after 30s" : redactSecrets(errorMessage(e));
		throw new Error(`request to ${url} failed (${detail})`);
	}
	const text = await res.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : {};
	} catch {
		/* keep raw text */
	}
	return { status: res.status, body };
}

async function callMcpTool(baseUrl: string, name: string, toolArgs: Record<string, unknown>): Promise<unknown> {
	const { status, body } = await fetchJson(`${baseUrl}/mcp`, {
		method: "POST",
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: toolArgs },
		}),
	});
	if (status >= 400 || !isRecord(body)) {
		throw new Error(`MCP call ${name} failed (${status}): ${JSON.stringify(body)}`);
	}
	if (isRecord(body.error)) {
		const msg = typeof body.error.message === "string" ? body.error.message : JSON.stringify(body.error);
		throw new Error(`MCP error: ${msg}`);
	}
	const result = isRecord(body.result) ? body.result : undefined;
	const text =
		result && Array.isArray(result.content) && isRecord(result.content[0]) && typeof result.content[0].text === "string"
			? result.content[0].text
			: JSON.stringify(result);
	if (result?.isError) throw new Error(text);
	return text;
}

async function runAtlasCommand(atlasArgs: readonly string[]): Promise<void> {
	const [sub, ...rawRest] = atlasArgs;
	const urlPick = takeFlag(rawRest, "--url");
	let rest = urlPick.rest;
	const urlOpt = urlPick.value;

	switch (sub ?? "") {
		case "validate": {
			const dir = rest[0] ?? ".";
			const res = await readLocalBundle(dir);
			for (const w of res.warnings) console.warn(`WARN: ${w}`);
			for (const e of res.errors) console.error(`ERROR: ${e}`);
			console.log(
				`Validated ${res.bundle.features.length} feature(s), ${res.bundle.glossary.length} glossary term(s): ${res.errors.length} error(s), ${res.warnings.length} warning(s).`,
			);
			if (res.errors.length > 0) process.exitCode = 1;
			return;
		}
		case "push": {
			const dryFlag = hasBoolFlag(rest, "--dry-run");
			rest = dryFlag.rest;
			const forceFlag = hasBoolFlag(rest, "--force");
			rest = forceFlag.rest;
			const pinsFlag = hasBoolFlag(rest, "--replace-pins");
			rest = pinsFlag.rest;
			const dir = rest[0] ?? ".";
			const res = await readLocalBundle(dir);
			for (const w of res.warnings) console.warn(`WARN: ${w}`);
			if (res.errors.length > 0) {
				for (const e of res.errors) console.error(`ERROR: ${e}`);
				throw new Error(`bundle validation failed (${res.errors.length} error(s))`);
			}
			if (dryFlag.present) {
				console.log(
					`Dry run OK: ${res.bundle.features.length} feature(s), ${res.bundle.glossary.length} glossary term(s).`,
				);
				return;
			}
			const baseUrl = requireAtlasUrl(urlOpt);
			const expectedRevisions = forceFlag.present ? undefined : res.explicitRevisions;
			const { status, body } = await fetchJson(`${baseUrl}/atlas/bundle`, {
				method: "POST",
				body: JSON.stringify({
					bundle: res.bundle,
					...(expectedRevisions && Object.keys(expectedRevisions).length > 0 ? { expectedRevisions } : {}),
					force: forceFlag.present,
					replacePins: pinsFlag.present,
				}),
			});
			if (status === 409 && isRecord(body)) {
				const slug = typeof body.slug === "string" ? body.slug : "?";
				const exp = typeof body.expectedRevision === "number" ? String(body.expectedRevision) : "?";
				const act = typeof body.actualRevision === "number" ? String(body.actualRevision) : "?";
				throw new Error(
					`Revision conflict on "${slug}": expected ${exp}, server is at ${act}. Pull latest changes first or pass --force.`,
				);
			}
			if (status >= 400) {
				throw new Error(`Push failed (${status}): ${JSON.stringify(body)}`);
			}
			console.log(JSON.stringify(body, null, 2));
			return;
		}
		case "pull": {
			const dir = rest[0] ?? ".";
			const baseUrl = requireAtlasUrl(urlOpt);
			const { status, body } = await fetchJson(`${baseUrl}/atlas/bundle`);
			if (status >= 400) throw new Error(`Pull failed (${status}): ${JSON.stringify(body)}`);
			const bundle = toAtlasBundle(AtlasBundleSchema.parse(body));
			await writeLocalBundle(dir, bundle);
			console.log(
				`Pulled ${bundle.features.length} feature(s), ${bundle.glossary.length} glossary term(s) into ${dir}`,
			);
			return;
		}
		case "list": {
			const repoPick = takeFlag(rest, "--repo");
			rest = repoPick.rest;
			const staleFlag = hasBoolFlag(rest, "--stale");
			const baseUrl = requireAtlasUrl(urlOpt);
			const text = await callMcpTool(baseUrl, "atlas_list", {
				...(repoPick.value ? { repo: repoPick.value } : {}),
				...(staleFlag.present ? { staleOnly: true } : {}),
			});
			console.log(text);
			return;
		}
		case "show": {
			const slug = rest[0];
			if (!slug) throw new Error("usage: bumblebee atlas show <slug> [--url <url>]");
			const baseUrl = requireAtlasUrl(urlOpt);
			console.log(await callMcpTool(baseUrl, "atlas_get", { slug }));
			return;
		}
		case "refresh": {
			const target = rest[0];
			if (!target) throw new Error("usage: bumblebee atlas refresh <owner/repo|slug> [--url <url>]");
			const baseUrl = requireAtlasUrl(urlOpt);
			const argsObj = target.includes("/") ? { repo: target } : { slug: target };
			console.log(await callMcpTool(baseUrl, "atlas_refresh", argsObj));
			return;
		}
		case "log": {
			const limitPick = takeFlag(rest, "--limit");
			const limit = limitPick.value ? Number(limitPick.value) : 20;
			const baseUrl = requireAtlasUrl(urlOpt);
			const { status, body } = await fetchJson(`${baseUrl}/atlas/journal?limit=${encodeURIComponent(String(limit))}`);
			if (status >= 400 || !isRecord(body) || !Array.isArray(body.entries)) {
				throw new Error(`Log failed (${status}): ${JSON.stringify(body)}`);
			}
			for (const entry of body.entries as JournalEntry[]) {
				console.log(`${entry.id}  ${entry.at}  ${entry.source}/${entry.actor}  ${entry.action}  ${entry.target}`);
			}
			return;
		}
		case "revert": {
			const forceFlag = hasBoolFlag(rest, "--force");
			const entryId = forceFlag.rest[0];
			if (!entryId) throw new Error("usage: bumblebee atlas revert <journalEntryId> [--force] [--url <url>]");
			const baseUrl = requireAtlasUrl(urlOpt);
			const { status, body } = await fetchJson(`${baseUrl}/atlas/revert`, {
				method: "POST",
				body: JSON.stringify({ entryId, ...(forceFlag.present ? { force: true } : {}) }),
			});
			if (status === 409 && isRecord(body)) {
				throw new Error(
					`Revert conflict (${String(typeof body.error === "string" ? body.error : "state changed")}). Pass --force to override.`,
				);
			}
			if (status >= 400) throw new Error(`Revert failed (${status}): ${JSON.stringify(body)}`);
			console.log(JSON.stringify(body, null, 2));
			return;
		}
		default:
			console.log(
				"usage: bumblebee atlas <validate <dir>|push <dir>|pull <dir>|list|show <slug>|refresh <repo|slug>|log|revert <id>> [--url <url>]",
			);
			process.exitCode = sub ? 1 : 0;
	}
}

const REVIEW_USAGE =
	"usage: bumblebee review [--base <ref>] [--head <ref>] [--repo <path>] [--no-ai] [--force] [--wait] [--format text|md|json] [--out <file>]";

/**
 * Exit codes: 0 the gate passed, 1 it failed (blocking findings or incomplete scanners), 2 the review couldn't
 * finish (setup missing, a model rate-limited, cancelled).
 */
async function runReviewCommand(list: readonly string[]): Promise<void> {
	let rest = [...list];
	const flag = (name: string) => {
		const r = takeFlag(rest, name);
		rest = r.rest;
		return r.value;
	};
	const bool = (name: string) => {
		const r = hasBoolFlag(rest, name);
		rest = r.rest;
		return r.present;
	};
	const base = flag("--base");
	const head = flag("--head");
	const repo = flag("--repo") ?? ".";
	const formatFlag = flag("--format");
	const format = formatFlag ?? "text";
	const outFile = flag("--out");
	const noAi = bool("--no-ai");
	const force = bool("--force");
	const wait = bool("--wait");
	if (rest.length || (format !== "text" && format !== "md" && format !== "json")) {
		console.error(REVIEW_USAGE);
		process.exitCode = 2;
		return;
	}
	// loaded here, not at the top: the review pulls in the whole pipeline, which other commands don't need
	const { reviewLocal } = await import("./local/review.ts");
	const { renderLocal } = await import("./local/render.ts");
	const { humanLog, terminalStatus } = await import("./local/progress-view.ts");
	const { setLogWriter } = await import("./log.ts");
	const status = terminalStatus(process.stderr, { prefix: "🐝 " });
	// warnings go above the live status line, not through it, as a line a person reads (not pino's JSON)
	setLogWriter((line) => status.raw(humanLog(line)));
	const out = await reviewLocal({
		repo,
		...(head ? { head } : {}),
		...(base ? { base } : {}),
		ai: !noAi,
		force,
		wait,
		onProgress: (line) => status.line(line),
		onSnapshot: (snap) => status.progress(snap),
	}).finally(() => status.close());
	switch (out.kind) {
		case "blocked":
			for (const p of out.problems) console.error(`${p.level}: ${p.what}\n  fix: ${p.fix}`);
			process.exitCode = 2;
			return;
		case "cancelled":
			console.error("cancelled");
			process.exitCode = 2;
			return;
		case "running":
			console.error(`this review (same repository, commits and options) is already running in process ${out.pid}`);
			process.exitCode = 2;
			return;
		case "failed":
			console.error(`the review failed: ${out.message}`);
			process.exitCode = 2;
			return;
		case "disabled":
			console.error("Bumblebee is disabled for this repository (`enabled: false` in the base's .bumblebee/config.yml)");
			process.exitCode = 0;
			return;
		case "unavailable":
			console.error(
				out.gaveUp
					? `${out.note}. Gave up after waiting; run it again later.`
					: `${out.note}. Run it again then, or with --wait to wait for it.`,
			);
			process.exitCode = 2;
			return;
		case "done": {
			const text = renderLocal(out.report, format);
			if (outFile) {
				// with no --format, the file gets markdown and the terminal the text report; otherwise the file gets it as asked
				writeFileSync(outFile, formatFlag ? text : renderLocal(out.report, "md"));
				console.error(`report written to ${outFile}`);
				if (!formatFlag) process.stdout.write(text);
			} else process.stdout.write(text);
			process.exitCode = out.report.gate.conclusion === "failure" ? 1 : 0;
			return;
		}
	}
}

async function runIndexCommand(list: readonly string[]): Promise<void> {
	const refPick = takeFlag(list, "--ref");
	const ref = refPick.value ?? "HEAD";
	const repoPath = refPick.rest[0] ?? ".";
	const config = loadLocalConfig();
	if (!config.embed.apiKey) {
		throw new Error("GEMINI_API_KEY (or GOOGLE_API_KEY) is required to build the Gemini embedding index");
	}
	const { git, Workspace } = await import("./git/workspace.ts");
	const { localCommit, localRepoId } = await import("./review/pipeline.ts");
	const { buildSnapshot } = await import("./index/embed.ts");

	const top = (await git(repoPath, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
	if (!top) throw new Error(`${repoPath} is not inside a git repository`);
	const realTop = realpathSync(top);
	const sha = await localCommit(realTop, ref, "ref");
	const repoId = localRepoId(realTop);

	for (const dir of [config.paths.mirrors, config.paths.worktrees, config.paths.index]) {
		mkdirSync(dir, { recursive: true });
	}
	const workspace = new Workspace(config.paths.mirrors, config.paths.worktrees);
	const mirror = await workspace.fetch(repoId, realTop, undefined, [
		"+HEAD:refs/bb/local/fetched/HEAD",
		"+refs/heads/*:refs/bb/local/fetched/heads/*",
		"+refs/remotes/*:refs/bb/local/fetched/remotes/*",
	]);
	const repoDir = join(config.paths.index, repoId.replace("/", "__"));
	const r = await buildSnapshot(mirror, sha, repoDir, {
		cacheDir: join(config.paths.index, "cache"),
		config: config.embed,
	});
	console.log(
		JSON.stringify(
			{
				repo: repoId,
				ref,
				sha: sha.slice(0, 12),
				model: config.embed.model,
				dims: config.embed.dims,
				...r,
			},
			null,
			2,
		),
	);
}

async function localStatus() {
	const config = loadLocalConfig();
	const { createHarnessRuntime } = await import("./harnesses/registry.ts");
	const { createBumblebeeModels } = await import("./models/index.ts");
	const { osvDbStatus } = await import("./scanners/registry.ts");

	const { harnessesConfig, harnesses } = createHarnessRuntime({
		...(config.harnesses.configPath ? { configPath: config.harnesses.configPath } : {}),
		...(config.harnesses.opusSlots !== undefined ? { opusSlots: config.harnesses.opusSlots } : {}),
		...(config.toolsDir ? { toolsDir: config.toolsDir } : {}),
		...(config.harnesses.agyHome ? { agyHome: config.harnesses.agyHome } : {}),
		models: () => createBumblebeeModels(config),
	});
	const readiness = await harnesses.checkReadiness();
	return {
		mode: "local",
		harnessesConfig: harnessesConfig.sourcePath ?? "defaults",
		harnesses: readiness.map((r) => ({
			kind: r.harness,
			pool: harnessesConfig.harnesses[r.harness].pool,
			concurrency: harnessesConfig.harnesses[r.harness].concurrency,
			ready: r.status.ok,
			...(r.status.ok ? {} : { detail: r.status.what, fix: r.status.fix }),
		})),
		roles: Object.fromEntries(
			Object.entries(harnessesConfig.roles).map(([role, cfg]) => [
				role,
				{
					harness: cfg.harness,
					...(cfg.model ? { model: cfg.model } : {}),
					effort: cfg.effort,
					...(cfg.stage1 ? { stage1: true } : {}),
				},
			]),
		),
		keys: {
			gemini: Boolean(config.embed.apiKey),
		},
		osvDb: osvDbStatus(config.paths.osvDb),
	};
}

async function main(): Promise<void> {
	const sockets = cliPaths();
	switch (command) {
		case "status": {
			if (existsSync(sockets.adminSocket)) {
				console.log(JSON.stringify(await callAdmin(sockets.adminSocket, "status"), null, 2));
			} else {
				console.log(JSON.stringify(await localStatus(), null, 2));
			}
			return;
		}
		case "index": {
			await runIndexCommand(args);
			return;
		}
		case "refresh-osv": {
			if (!existsSync(sockets.adminSocket)) {
				// no server here: refresh the local data dir's database (what `review` uses)
				const { refreshOsvDb } = await import("./scanners/osv.ts");
				const { binResolver } = await import("./scanners/registry.ts");
				const config = loadLocalConfig();
				console.error(`no server running; refreshing ${config.paths.osvDb} (~260 MB)…`);
				const r = await refreshOsvDb(
					binResolver(config.toolsDir)("osv-scanner"),
					config.paths.osvDb,
					join(import.meta.dirname, "..", "rules", "osv-probe"),
				);
				console.log(r.detail);
				process.exitCode = r.ok ? 0 : 1;
				return;
			}
			const r = await callAdmin(sockets.adminSocket, "refresh-osv", undefined, ADMIN_DEFAULTS.osvRefreshCallTimeoutMs);
			console.log(r.detail);
			process.exitCode = r.ok ? 0 : 1;
			return;
		}
		case "review": {
			try {
				await runReviewCommand(args);
			} catch (e: unknown) {
				console.error(`the review failed: ${redactSecrets(errorMessage(e))}`);
				process.exitCode = 2;
			}
			return;
		}
		case "reconcile": {
			const r = await callAdmin(sockets.adminSocket, "reconcile", undefined, ADMIN_DEFAULTS.reconcileCallTimeoutMs);
			console.log(JSON.stringify(r, null, 2));
			process.exitCode = r.failed.length > 0 ? 1 : 0;
			return;
		}
		case "atlas": {
			await runAtlasCommand(args);
			return;
		}
		case undefined:
			console.log("usage: bumblebee <review|index|status|refresh-osv|reconcile|atlas ...>");
			process.exitCode = 0;
			return;
		default:
			console.log("usage: bumblebee <review|index|status|refresh-osv|reconcile|atlas ...>");
			process.exitCode = 1;
	}
}

main().catch((e: unknown) => {
	console.error(redactSecrets(errorMessage(e)));
	process.exit(1);
});
