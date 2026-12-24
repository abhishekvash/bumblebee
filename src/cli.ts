/**
 * bumblebee CLI. Talks to the running server over unix socket (admin) or HTTP (Atlas MCP/sync), never opening
 * the server's SQLite storage. `setup`, `update`, `tui`, `review`, `status`, `index`, `login`, and `refresh-osv` work locally without a server.
 *
 *   bumblebee                                  (opens TUI in interactive TTY; prints usage otherwise)
 *   bumblebee tui [--repo <path>]
 *   bumblebee review [--base <ref>] [--head <ref>] [--repo <path>] [--working-tree|--only-uncommitted|--committed]
 *                    [--no-ai] [--no-design] [--no-untracked] [--no-history] [--full] [--force] [--wait]
 *                    [--agent [--min-severity critical|high|medium|low] [--include-design]]
 *                    [--format text|md|json] [--out <file>]
 *   bumblebee index [path] [--ref <ref>]
 *   bumblebee setup [--yes | --list | --use <subscriptions> --stage <stage>=<model>]
 *   bumblebee update
 *   bumblebee status
 *   bumblebee login openai-codex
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
import type { Severity } from "./core/finding.ts";
import { redactSecrets } from "./core/redact.ts";
import { clockTime } from "./core/time.ts";
import type { LocalOutcome, LocalReviewScope } from "./local/types.ts";

const [command, ...args] = process.argv.slice(2);

const ROOT_USAGE = [
	"usage: bumblebee [setup|update|tui|review|index|status|login|refresh-osv|reconcile|atlas ...]",
	"",
	"  bumblebee                     Open the interactive TUI (in a TTY)",
	"  bumblebee tui [--repo <dir>]  Open the TUI on a repository",
	"  bumblebee review [flags]      Review a local branch or working tree (use --agent for closed-loop agents)",
	"  bumblebee setup               Set up or repair local reviews (models, scanners, agent skill)",
	"  bumblebee update              Get the latest version and everything it needs",
	"  bumblebee status              Show harness, scanner, and OSV readiness",
	"  bumblebee login openai-codex  Sign in to the ChatGPT/Codex subscription (for `pi-codex` roles)",
	"  bumblebee refresh-osv         Refresh the offline OSV vulnerability database",
	"  bumblebee index [dir]         Pre-warm the Gemini Embedding 2 codebase snapshot",
	"  bumblebee reconcile           Trigger catch-up sync on a running server",
	"  bumblebee atlas <cmd>         Manage Atlas bundles & journal",
].join("\n");

const REVIEW_USAGE =
	"usage: bumblebee review [--base <ref>] [--head <ref>] [--repo <path>] [--working-tree|--only-uncommitted|--committed] [--no-ai] [--no-design] [--no-untracked] [--no-history] [--full] [--force] [--wait] [--agent [--min-severity critical|high|medium|low] [--include-design]] [--format text|md|json] [--out <file>]";

const VALID_MIN_SEVERITY = new Set<Severity>(["critical", "high", "medium", "low"]);
const AGENT_STDOUT_CAP = 24_000;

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

function agentTrailer(payload: Record<string, unknown>): string {
	return `BUMBLEBEE_RESULT ${JSON.stringify(payload)}\n`;
}

/**
 * Exit codes:
 * - Standard mode: 0 gate passed, 1 gate failed, 2 couldn't finish.
 * - `--agent` mode: 0 clean, 1 fixable findings remain, 2 infra/blocked/AI failed, 3 rate-limited, 130 cancelled.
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
	if (bool("--help") || bool("-h")) {
		console.log(REVIEW_USAGE);
		process.exitCode = 0;
		return;
	}
	const base = flag("--base");
	const head = flag("--head");
	const repo = flag("--repo") ?? ".";
	const formatFlag = flag("--format");
	const format = formatFlag ?? "text";
	const outFile = flag("--out");
	const minSeverityFlag = flag("--min-severity");
	const noAi = bool("--no-ai");
	const noDesign = bool("--no-design");
	const includeDesign = bool("--include-design");
	const noUntracked = bool("--no-untracked");
	const noHistory = bool("--no-history");
	const full = bool("--full");
	const force = bool("--force");
	const wait = bool("--wait");
	const agent = bool("--agent");
	const workingTree = bool("--working-tree");
	const onlyUncommitted = bool("--only-uncommitted");
	const committed = bool("--committed");

	const scopeCount = Number(workingTree) + Number(onlyUncommitted) + Number(committed);
	if (
		rest.length > 0 ||
		scopeCount > 1 ||
		(format !== "text" && format !== "md" && format !== "json") ||
		(!agent && (minSeverityFlag !== undefined || includeDesign))
	) {
		console.error(REVIEW_USAGE);
		process.exitCode = 2;
		return;
	}
	const minSeverity: Severity = (minSeverityFlag ?? "medium") as Severity;
	if (minSeverityFlag !== undefined && !VALID_MIN_SEVERITY.has(minSeverity)) {
		console.error(`invalid --min-severity "${minSeverityFlag}": expected critical, high, medium, or low`);
		process.exitCode = 2;
		return;
	}
	const scope: LocalReviewScope = onlyUncommitted
		? "uncommitted-only"
		: workingTree
			? "working-tree"
			: committed
				? "committed"
				: agent
					? "working-tree"
					: "committed";
	if (scope !== "committed" && head && head !== "HEAD") {
		console.error("--head cannot be combined with --working-tree or --only-uncommitted");
		process.exitCode = 2;
		return;
	}

	const { reviewLocal } = await import("./local/review.ts");
	const { renderLocal } = await import("./local/render.ts");
	const { humanLog, progressLine, terminalStatus } = await import("./local/progress-view.ts");
	const { setLogWriter } = await import("./log.ts");

	const controller = new AbortController();
	const onSignal = () => controller.abort();
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	process.once("SIGHUP", onSignal);

	let lastHeartbeat = 0;
	const status = agent ? undefined : terminalStatus(process.stderr, { prefix: "🐝 " });
	const restoreLog = status ? setLogWriter((line) => status.raw(humanLog(line))) : undefined;

	try {
		const out = await reviewLocal({
			repo,
			...(head ? { head } : {}),
			...(base ? { base } : {}),
			scope,
			includeUntracked: !noUntracked,
			ai: !noAi,
			design: !noDesign,
			full,
			force,
			wait,
			...(!noHistory ? { historySource: agent ? "agent" : "cli" } : {}),
			signal: controller.signal,
			...(status
				? {
						onProgress: (line) => status.line(line),
						onSnapshot: (snap) => status.progress(snap),
					}
				: {
						// Quiet stderr in `--agent`: only 1 plain heartbeat line per minute so agent harnesses don't think it hung
						onSnapshot: (snap) => {
							const now = Date.now();
							if (!snap.finished && now - lastHeartbeat >= 60_000) {
								lastHeartbeat = now;
								process.stderr.write(`bumblebee: ${progressLine(snap)}\n`);
							}
						},
					}),
		});

		if (agent) {
			await handleAgentOutcome(out, {
				minSeverity,
				noAi,
				includeDesign,
				...(formatFlag ? { formatFlag } : {}),
				...(outFile ? { outFile } : {}),
				scope,
			});
			return;
		}

		switch (out.kind) {
			case "blocked":
				for (const p of out.problems) console.error(`${p.level}: ${p.what}\n  fix: ${p.fix}`);
				console.error("`bumblebee setup` walks through these.");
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
				console.error(
					"Bumblebee is disabled for this repository (`enabled: false` in the base's .bumblebee/config.yml)",
				);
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
					writeFileSync(outFile, formatFlag ? text : renderLocal(out.report, "md"));
					console.error(`report written to ${outFile}`);
					if (!formatFlag) process.stdout.write(text);
				} else process.stdout.write(text);
				process.exitCode = out.report.gate.conclusion === "failure" ? 1 : 0;
				return;
			}
		}
	} finally {
		status?.close();
		restoreLog?.();
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		process.removeListener("SIGHUP", onSignal);
	}
}

async function handleAgentOutcome(
	out: LocalOutcome,
	opts: {
		minSeverity: Severity;
		noAi: boolean;
		includeDesign: boolean;
		formatFlag?: string;
		outFile?: string;
		scope: LocalReviewScope;
	},
): Promise<void> {
	const { defaultExportPath, exportFixSpec, renderFixSpec, selectAgentFindings } = await import("./local/fix-spec.ts");
	const { findPriorReviewsForBranch } = await import("./local/history.ts");
	const { renderLocal } = await import("./local/render.ts");

	switch (out.kind) {
		case "blocked":
			for (const p of out.problems) console.error(`${p.level}: ${p.what}\n  fix: ${p.fix}`);
			console.error("The user can fix these by running `bumblebee setup` in a terminal.");
			process.stdout.write(agentTrailer({ exit: 2, kind: "blocked" }));
			process.exitCode = 2;
			return;
		case "cancelled":
			console.error("cancelled");
			process.stdout.write(agentTrailer({ exit: 130, kind: "cancelled" }));
			process.exitCode = 130;
			return;
		case "running":
			console.error(`review already running in process ${out.pid}`);
			process.stdout.write(agentTrailer({ exit: 2, kind: "running", pid: out.pid }));
			process.exitCode = 2;
			return;
		case "failed":
			console.error(`review failed: ${out.message}`);
			process.stdout.write(agentTrailer({ exit: 2, kind: "failed" }));
			process.exitCode = 2;
			return;
		case "unavailable": {
			const retryNote = out.retryAt ? ` (retry after ${clockTime(out.retryAt, { timeZone: "local" })})` : "";
			console.error(`${out.note}${retryNote}`);
			process.stdout.write(
				agentTrailer({ exit: 3, kind: "unavailable", ...(out.retryAt ? { retryAt: out.retryAt } : {}) }),
			);
			process.exitCode = 3;
			return;
		}
		case "disabled":
			process.stdout.write("Bumblebee review skipped: disabled by repository policy (`enabled: false`).\n");
			process.stdout.write(agentTrailer({ exit: 0, kind: "disabled", findings: 0, blocking: 0 }));
			process.exitCode = 0;
			return;
		case "done": {
			const r = out.report;
			// Prevent false-clean exit 0 when AI was requested but refused (tooLarge) or failed
			if (!opts.noAi && r.files > 0) {
				if (r.plan.size === "refused") {
					console.error(
						`Diff exceeds automatic AI review ceiling (${r.plan.units} units). Split changes, update exclude, or pass --force.`,
					);
					process.stdout.write(
						agentTrailer({
							exit: 2,
							kind: "ai_refused",
							units: r.plan.units,
							...(out.savedId ? { reviewId: out.savedId } : {}),
						}),
					);
					process.exitCode = 2;
					return;
				}
				if (r.ai.status === "failed") {
					console.error(`AI review failed: ${r.ai.detail ?? "unknown error"}`);
					process.stdout.write(
						agentTrailer({ exit: 2, kind: "ai_failed", ...(out.savedId ? { reviewId: out.savedId } : {}) }),
					);
					process.exitCode = 2;
					return;
				}
			}

			const config = loadLocalConfig();
			const { prior, priorTriage } = findPriorReviewsForBranch(
				config.paths.localHistory,
				r.repo,
				r.branch,
				out.savedId ? { excludeId: out.savedId } : {},
			);
			const { items, suppressedByPriorDrop } = selectAgentFindings(r, {
				minSeverity: opts.minSeverity,
				...(prior ? { prior } : {}),
				...(priorTriage ? { priorTriage } : {}),
			});

			// Any incomplete security scanner or blocking check with 0 code findings is unfixable in working tree -> exit 2
			if (items.length === 0 && r.gate.blocking.length === 0 && r.gate.incomplete.length > 0) {
				for (const inc of r.gate.incomplete) {
					console.error(
						`incomplete check/scanner \`${inc.scanner}\` (${inc.completion})${inc.detail ? `: ${inc.detail}` : ""}`,
					);
				}
				for (const p of r.problems) console.error(`fix: ${p.fix}`);
				process.stdout.write(
					agentTrailer({
						exit: 2,
						kind: "incomplete_scanner",
						findings: 0,
						blocking: 0,
						...(out.savedId ? { reviewId: out.savedId } : {}),
					}),
				);
				process.exitCode = 2;
				return;
			}

			if (items.length === 0 && r.gate.conclusion !== "failure") {
				const aiDisabledByRepo =
					r.ai.status === "disabled" && r.aiCoverage.reasons.includes("AI review disabled in repo config");
				if (!opts.noAi && !aiDisabledByRepo && r.files > 0 && !r.aiCoverage.full) {
					const reason = r.aiCoverage.reasons.join("; ") || r.ai.detail || "incomplete AI review";
					console.error(`AI review coverage incomplete (${reason}); cannot report clean.`);
					process.stdout.write(
						agentTrailer({
							exit: 2,
							kind: "ai_partial",
							findings: 0,
							blocking: 0,
							files: r.files,
							...(out.savedId ? { reviewId: out.savedId } : {}),
						}),
					);
					process.exitCode = 2;
					return;
				}
				const coverageNote = opts.noAi
					? "deterministic checks only; AI not run"
					: aiDisabledByRepo
						? "deterministic checks only; AI disabled in repo config"
						: "full coverage";
				const untrackedNote = r.includedUntracked?.length
					? `, ${r.includedUntracked.length} untracked included`
					: r.skippedUntracked?.length
						? `, ${r.skippedUntracked.length} untracked skipped`
						: "";
				process.stdout.write(
					`Bumblebee review clean: ${r.files} file(s) (${r.base.ref}..${r.head.ref}, scope: ${opts.scope}${untrackedNote}; ${coverageNote}), gate passed, 0 findings at/above ${opts.minSeverity}.\n`,
				);
				process.stdout.write(
					agentTrailer({
						exit: 0,
						findings: 0,
						blocking: 0,
						files: r.files,
						...(out.savedId ? { reviewId: out.savedId } : {}),
					}),
				);
				process.exitCode = 0;
				return;
			}

			const specMarkdown = renderFixSpec({
				report: r,
				items,
				includeDesign: opts.includeDesign,
				mode: "agent",
				suppressedByPriorDrop,
			});
			const specPath = opts.outFile ?? defaultExportPath(config.paths.exports, r, "agent");
			exportFixSpec({ path: specPath, markdown: specMarkdown });

			if (opts.formatFlag === "json") {
				process.stdout.write(renderLocal(r, "json"));
			} else if (specMarkdown.length > AGENT_STDOUT_CAP) {
				process.stdout.write(
					`${specMarkdown.slice(0, AGENT_STDOUT_CAP)}\n\n… (truncated at ${AGENT_STDOUT_CAP} chars; full fix spec written to ${specPath})\n`,
				);
			} else {
				process.stdout.write(specMarkdown);
			}
			process.stdout.write(
				agentTrailer({
					exit: 1,
					findings: items.length,
					blocking: r.gate.blocking.length,
					...(out.savedId ? { reviewId: out.savedId } : {}),
					specPath,
				}),
			);
			process.exitCode = 1;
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

const SETUP_USAGE = [
	"usage: bumblebee setup                    ask about everything (in a terminal)",
	"       bumblebee setup --yes              ask nothing, keep earlier choices",
	"       bumblebee setup --list             print subscriptions, models and stages as JSON",
	"       bumblebee setup [--use <claude,chatgpt,antigravity>] [--stage <stage>=<subscription>/<model>[@low|medium|high]]...",
	"                                          choose without questions; <stage>=recommended undoes a pick",
].join("\n");

async function runSetupCommand(list: readonly string[]): Promise<void> {
	const { runSetup, setupReport } = await import("./local/setup.ts");
	if (list.length === 1 && list[0] === "--list") {
		console.log(JSON.stringify(await setupReport(), null, 2));
		return;
	}
	const { isSubscriptionId } = await import("./local/stage-models.ts");
	const stages: string[] = [];
	let use: string[] | undefined;
	let yes = false;
	for (let i = 0; i < list.length; i++) {
		const next = list[i + 1];
		if (list[i] === "--yes") yes = true;
		else if (list[i] === "--stage" && next) stages.push(list[++i] ?? "");
		else if (list[i] === "--use" && next) use = (list[++i] ?? "").split(",").map((s) => s.trim());
		else throw new Error(SETUP_USAGE);
	}
	if (use && !use.every(isSubscriptionId)) throw new Error(SETUP_USAGE);
	const ready = await runSetup({
		yes: yes || use !== undefined || stages.length > 0,
		...(use ? { use: [...new Set(use.filter(isSubscriptionId))] } : {}),
		stages,
	});
	process.exitCode = ready ? 0 : 1;
}

async function runTuiCommand(list: readonly string[]): Promise<void> {
	const repoPick = takeFlag(list, "--repo");
	const repo = repoPick.value ?? repoPick.rest[0] ?? ".";
	const { runTui } = await import("./tui/index.ts");
	await runTui({ repo });
}

async function main(): Promise<void> {
	const sockets = cliPaths();
	switch (command) {
		case "--help":
		case "-h":
		case "help":
			console.log(ROOT_USAGE);
			process.exitCode = 0;
			return;
		case "tui":
			await runTuiCommand(args);
			return;
		case "setup": {
			await runSetupCommand(args);
			return;
		}
		case "update": {
			const { updateBumblebee } = await import("./local/update.ts");
			process.exitCode = updateBumblebee() ? 0 : 1;
			return;
		}
		case "status": {
			if (existsSync(sockets.adminSocket)) {
				console.log(JSON.stringify(await callAdmin(sockets.adminSocket, "status"), null, 2));
			} else {
				const { localStatus } = await import("./local/preflight.ts");
				console.log(JSON.stringify(await localStatus(), null, 2));
			}
			return;
		}
		case "login": {
			if (args[0] !== "openai-codex") {
				throw new Error("usage: bumblebee login openai-codex   (for Claude, run `claude auth login`)");
			}
			const { loginCodex } = await import("./local/login.ts");
			await loginCodex();
			return;
		}
		case "index": {
			await runIndexCommand(args);
			return;
		}
		case "refresh-osv": {
			if (!existsSync(sockets.adminSocket)) {
				const { refreshLocalOsvDb } = await import("./local/preflight.ts");
				const config = loadLocalConfig();
				console.error(`no server running; refreshing ${config.paths.osvDb} (~260 MB)…`);
				const r = await refreshLocalOsvDb(config);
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
			if (process.stdin.isTTY && process.stdout.isTTY) {
				await runTuiCommand([]);
				return;
			}
			console.log(ROOT_USAGE);
			process.exitCode = 0;
			return;
		default:
			console.log(ROOT_USAGE);
			process.exitCode = 1;
	}
}

main().catch((e: unknown) => {
	console.error(redactSecrets(errorMessage(e)));
	process.exit(1);
});
