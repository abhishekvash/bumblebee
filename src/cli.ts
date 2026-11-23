/**
 * bumblebee CLI. Talks to the running server over unix sockets (admin/login) or HTTP (Atlas MCP/sync),
 * never opening the SQLite storage itself.
 *
 *   bumblebee status
 *   bumblebee refresh-osv
 *   bumblebee reconcile
 *   bumblebee login <provider>
 *   bumblebee atlas <validate|push|pull|list|show|refresh|log|revert>
 */
import { createInterface } from "node:readline/promises";
import { runLogin } from "./admin/login.ts";
import { callAdmin } from "./admin/socket.ts";
import { readLocalBundle, writeLocalBundle } from "./atlas/bundle.ts";
import { AtlasBundleSchema, type JournalEntry, toAtlasBundle } from "./atlas/schema.ts";
import { ADMIN_DEFAULTS } from "./config/constants.ts";
import { cliAtlasHeaders, cliAtlasUrl, cliPaths } from "./config/env.ts";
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

async function main(): Promise<void> {
	const sockets = cliPaths();
	switch (command) {
		case "status": {
			console.log(JSON.stringify(await callAdmin(sockets.adminSocket, "status"), null, 2));
			return;
		}
		case "refresh-osv": {
			const r = await callAdmin(sockets.adminSocket, "refresh-osv", undefined, ADMIN_DEFAULTS.osvRefreshCallTimeoutMs);
			console.log(r.detail);
			process.exitCode = r.ok ? 0 : 1;
			return;
		}
		case "reconcile": {
			const r = await callAdmin(sockets.adminSocket, "reconcile", undefined, ADMIN_DEFAULTS.reconcileCallTimeoutMs);
			console.log(JSON.stringify(r, null, 2));
			process.exitCode = r.failed.length > 0 ? 1 : 0;
			return;
		}
		case "login": {
			const provider = args[0];
			if (!provider) throw new Error("usage: bumblebee login <provider>   (e.g. openai-codex)");
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				await runLogin(sockets.loginSocket, provider, {
					print: (e) => {
						switch (e.type) {
							case "auth_url":
								console.log(`\nOpen this URL to sign in:\n  ${e.url}\n${e.instructions ?? ""}`);
								break;
							case "device_code":
								console.log(`\nGo to ${e.verificationUri} and enter code: ${e.userCode}\n`);
								break;
							case "message":
								console.log(e.text);
								break;
						}
					},
					ask: async (p) => {
						if (p.type === "select") {
							for (const [i, o] of p.options.entries()) console.log(`  ${i + 1}. ${o.label}`);
							const n = Number(await rl.question(`${p.message} [1-${p.options.length}]: `));
							const chosen = p.options[n - 1] ?? p.options[0];
							return chosen?.id ?? "";
						}
						return rl.question(`${p.message} `);
					},
				});
				console.log(`✓ logged in to ${provider}`);
			} finally {
				rl.close();
			}
			return;
		}
		case "atlas": {
			await runAtlasCommand(args);
			return;
		}
		case undefined:
			console.log("usage: bumblebee <status|refresh-osv|reconcile|login <provider>|atlas ...>");
			process.exitCode = 0;
			return;
		default:
			console.log("usage: bumblebee <status|refresh-osv|reconcile|login <provider>|atlas ...>");
			process.exitCode = 1;
	}
}

main().catch((e: unknown) => {
	console.error(redactSecrets(errorMessage(e)));
	process.exit(1);
});
