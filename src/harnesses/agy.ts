/**
 * Antigravity CLI (`agy`) external harness adapter.
 *
 * Uses empirically verified `agy 1.5.24` headless capabilities:
 *   - `--settings <file>` with `toolPermission: "request-review"`, `allowNonWorkspaceAccess: false`,
 *     `permissions.allow: ["read_file(<realpath(worktree)>)"]`, and explicit `permissions.deny` for
 *     `command(*)`, `write_file(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)`, and `mcp(*)`.
 *     (Note: `toolPermission: "strict"` ignores `permissions.allow`, and `read_file(<dir>)` grants recursive
 *     access without a `/**` glob suffix.)
 *   - `--input-format stream-json --output-format stream-json --json-schema <file> --print ""`:
 *     delivers arbitrarily large prompts over stdin as `{"event":"user","message":{"content":"..."}}`, streams real
 *     `read_file` tool events to reconstruct `ReadSpan[]` + live `onRead` progress, and returns validated
 *     `structured_output`, token `usage`, and `conversation_id` (for `--resume` in 2-turn Design Review).
 *   - Spawns detached in its own process group so aborts and shutdowns reap the full child tree.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Context } from "@earendil-works/chord/context";
import { z } from "zod";
import type { ReadSpan } from "../agents/tools.ts";
import { hostProcessEnv } from "../config/env.ts";
import { findBin } from "../core/bin.ts";
import { errorMessage, isRecord } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { classifyFailure, retryAfterHint } from "../models/admission.ts";
import type {
	HarnessAdapter,
	HarnessEntry,
	HarnessFailureKind,
	HarnessModel,
	HarnessRequest,
	HarnessResult,
	ResolvedRoleHarness,
} from "./types.ts";

const AGY_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const AGY_TOOL_CONTRACT = [
	"## Headless Tool Rules (strict)",
	"- Your ONLY available worktree inspection tool is `read_file`.",
	"- NEVER call `run_command` (shell commands are denied) and NEVER call `invoke_subagent`, `define_subagent`, `run_workflow`, or `swarm` (subagents and workflows are forbidden on headless review passes).",
	"- Do NOT guess file paths blindly with `read_file`. Only read exact paths that appear in the diff, changed files, repository file tree, caller/import index, or dossier provided in this prompt.",
	"- Batch scoped `read_file` calls (`StartLine`/`EndLine`) on known paths, then submit your structured JSON result.",
].join("\n");

const AGY_NO_TOOL_CONTRACT = [
	"## Headless Tool Rules (strict)",
	"- Do NOT call any tools, shell commands, or subagents (`read_file`, `run_command`, `invoke_subagent`, `define_subagent`, `run_workflow`, `swarm`).",
	"- Answer directly from the prompt input and return your structured JSON result.",
].join("\n");

function agyEffort(effort: string): string | undefined {
	if (AGY_EFFORTS.has(effort)) return effort;
	if (effort === "minimal") return "low";
	return undefined;
}

/**
 * `agy models` prints `<id>\t<label>` with one id per effort (`gemini-4-neon-high`, `Gemini Neon (High)`). Effort is
 * passed separately, so those fold into one model. Orchestrators spawn agents, which reviews forbid.
 */
export function parseAgyModels(stdout: string): HarnessModel[] {
	const byId = new Map<string, HarnessModel>();
	for (const line of stdout.split("\n")) {
		const [rawId, rawLabel] = line.split("\t");
		if (!rawId || !rawLabel || rawId.includes("orchestrator")) continue;
		const id = rawId.trim().replace(/-(low|medium|high|xhigh|max)$/, "");
		if (!byId.has(id)) byId.set(id, { id, label: rawLabel.trim().replace(/ \((Low|Medium|High|XHigh|Max)\)$/, "") });
	}
	return [...byId.values()];
}

/** Allow-listed environment for `agy` (never passes GEMINI_API_KEY, GitHub keys, or server secrets). */
function agyChildEnv(agyHome?: string): Record<string, string> {
	const host = hostProcessEnv();
	return {
		PATH: host.path,
		HOME: agyHome || host.home,
		TMPDIR: tmpdir(),
		LANG: "C.UTF-8",
		TERM: "dumb",
		DO_NOT_TRACK: "1",
	};
}

/**
 * Reconstruct exact [start, end] read span from `agy` `read_file` params + output.
 * Never fabricates a huge blind span (like `start + 2000`) when bounds are unknown.
 */
function resolveReadSpan(
	startParam: number,
	endParam: number | undefined,
	output: unknown,
): { start: number; end: number } | undefined {
	if (typeof output === "string") {
		// `agy` read_file emits "Showing lines A-B of N" when slicing a file
		const rangeMatch = /\bShowing lines\s+(\d+)\s*[-–]\s*(\d+)\b/i.exec(output);
		if (rangeMatch?.[1] && rangeMatch[2]) {
			const s = Number(rangeMatch[1]);
			const e = Number(rangeMatch[2]);
			if (s >= 1 && e >= s) return { start: s, end: e };
		}
		if (endParam !== undefined && endParam >= startParam) return { start: startParam, end: endParam };
		const countMatch = /\b(\d+)\s+lines?\b/i.exec(output);
		if (countMatch?.[1]) {
			const count = Math.min(800, Number(countMatch[1]));
			if (count >= 1) return { start: startParam, end: startParam + count - 1 };
		}
		// Fall back to actual line count returned in output (capped at 800, read_file's per-call limit)
		const trimmed = output.trim();
		if (trimmed.length > 0 && !/^(?:error|denied|not found|permission)/i.test(trimmed)) {
			const linesReturned = Math.min(800, trimmed.split("\n").length);
			return { start: startParam, end: startParam + linesReturned - 1 };
		}
	}
	if (endParam !== undefined && endParam >= startParam) return { start: startParam, end: endParam };
	return undefined;
}

function toRelativeWorktreePath(realWorktree: string, rawPath: string): string | undefined {
	if (!rawPath) return undefined;
	const abs = isAbsolute(rawPath) ? rawPath : join(realWorktree, rawPath);
	const rel = relative(realWorktree, abs);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return rel.replace(/\\/g, "/");
}

function mapFailureKind(text: string, denied: boolean, timedOut: boolean): HarnessFailureKind {
	if (timedOut || /print[_ -]?timeout|deadline exceeded/i.test(text)) return "timeout";
	if (/max[_ ]turns|turn[_ ]limit/i.test(text)) return "turn_limit";
	const k = classifyFailure(text);
	if (k === "rate_limit" || k === "billing" || k === "auth" || k === "transient") return k;
	if (denied) return "denied_action";
	return "other";
}

export type AgyAdapterDeps = {
	readonly toolsDir?: string;
	readonly agyHome?: string;
};

export function createAgyAdapter(deps: AgyAdapterDeps = {}): HarnessAdapter {
	const livePids = new Set<number>();

	return {
		kind: "agy",
		tracksReads: true,

		shutdown() {
			for (const pid of livePids) {
				try {
					process.kill(-pid, "SIGTERM");
				} catch {
					/* already exited */
				}
			}
			livePids.clear();
		},

		async checkReady(entry: HarnessEntry) {
			const bin = entry.bin ?? "agy";
			const resolved = findBin(bin, deps.toolsDir, hostProcessEnv().sanitizedPath);
			if (!resolved) {
				return {
					ok: false,
					what: `\`${bin}\` (Antigravity CLI) not found on PATH`,
					fix: "install Antigravity CLI (`agy`) and log in, or review without it (`bumblebee setup`, or reassign roles in harnesses.yml)",
				};
			}
			return { ok: true };
		},

		async listModels(entry: HarnessEntry) {
			const bin = findBin(entry.bin ?? "agy", deps.toolsDir, hostProcessEnv().sanitizedPath) ?? entry.bin ?? "agy";
			const stdout = await new Promise<string>((resolve, reject) => {
				const child = execFile(bin, ["models"], { env: agyChildEnv(deps.agyHome), timeout: 30_000 }, (error, out) =>
					error ? reject(error) : resolve(out),
				);
				child.stdin?.end();
			});
			return parseAgyModels(stdout);
		},

		async probe(entry: HarnessEntry, model: string) {
			const bin = findBin(entry.bin ?? "agy", deps.toolsDir, hostProcessEnv().sanitizedPath) ?? entry.bin ?? "agy";
			const args = [
				"--model",
				model,
				"--disable-slash-commands",
				"--print-timeout",
				"60s",
				"--print",
				"Reply with the single word OK. Do not use tools.",
			];
			const why = await new Promise<string | undefined>((resolve) => {
				const child = execFile(
					bin,
					args,
					{ cwd: tmpdir(), env: agyChildEnv(deps.agyHome), timeout: 90_000 },
					(error, stdout, stderr) => {
						if (error) resolve(stderr.trim() || stdout.trim() || errorMessage(error));
						else resolve(stdout.trim() ? undefined : stderr.trim() || "no reply");
					},
				);
				child.stdin?.end();
			});
			if (why === undefined) return { ok: true };
			return { ok: false, what: `agy/${model}: ${redactSecrets(why).slice(0, 300)}`, fix: "run `agy login`" };
		},

		async run<T>(
			_runtime: AnyRuntime,
			req: HarnessRequest<T>,
			resolved: ResolvedRoleHarness,
			_context: Context,
		): Promise<HarnessResult<T>> {
			const bin =
				findBin(resolved.bin ?? "agy", deps.toolsDir, hostProcessEnv().sanitizedPath) ?? resolved.bin ?? "agy";
			const realWorktree = await fs.realpath(req.worktree);
			const scratch = join(tmpdir(), `bb-agy-${process.pid}-${randomUUID().slice(0, 8)}`);
			await fs.mkdir(scratch, { recursive: true, mode: 0o700 });

			try {
				const settingsPath = join(scratch, "agy-settings.json");
				const schemaPath = join(scratch, "schema.json");
				const worktreeDir = realWorktree.replace(/\/+$/, "");
				const settings = {
					agentMode: "",
					toolPermission: "request-review",
					allowNonWorkspaceAccess: false,
					enableTerminalSandbox: false,
					useG1Credits: false,
					permissions: {
						allow: [`read_file(${worktreeDir})`],
						deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"],
					},
				};
				const jsonSchema = z.toJSONSchema(req.schema, { io: "input", unrepresentable: "any" });
				await Promise.all([
					fs.writeFile(settingsPath, JSON.stringify(settings), { mode: 0o600 }),
					fs.writeFile(schemaPath, JSON.stringify(jsonSchema), { mode: 0o600 }),
				]);

				const timeoutMs = req.timeoutMs ?? resolved.timeoutMin * 60_000;
				const timeoutSec = Math.max(30, Math.ceil(timeoutMs / 1000));
				const effort = agyEffort(resolved.effort);
				const argv = [
					"--settings",
					settingsPath,
					"--input-format",
					"stream-json",
					"--output-format",
					"stream-json",
					"--json-schema",
					schemaPath,
					"--disable-slash-commands",
					...(resolved.model ? ["--model", resolved.model] : []),
					...(effort ? ["--effort", effort] : []),
					"--print-timeout",
					`${timeoutSec}s`,
					"--print",
					"",
				];

				const toolContract = resolved.role === "plan_group" ? AGY_NO_TOOL_CONTRACT : AGY_TOOL_CONTRACT;
				return await runAgyProcess({
					bin,
					argv,
					cwd: realWorktree,
					env: agyChildEnv(deps.agyHome),
					prompt: `${req.instructions}\n\n${toolContract}\n\n${req.input}`,
					schema: req.schema,
					modelLabel: resolved.model ?? "agy",
					printTimeoutMs: timeoutSec * 1000,
					timeoutMs: timeoutSec * 1000 + 30_000,
					livePids,
					...(req.onRead ? { onRead: req.onRead } : {}),
					...(req.signal ? { signal: req.signal } : {}),
				});
			} finally {
				await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
			}
		},
	};
}

export const agyAdapter: HarnessAdapter = createAgyAdapter();

async function runAgyProcess<T>(o: {
	bin: string;
	argv: string[];
	cwd: string;
	env: Record<string, string>;
	prompt: string;
	schema: z.ZodType<T>;
	modelLabel: string;
	printTimeoutMs: number;
	timeoutMs: number;
	livePids: Set<number>;
	onRead?: (path: string) => void;
	signal?: AbortSignal;
}): Promise<HarnessResult<T>> {
	o.signal?.throwIfAborted();
	const startedAt = Date.now();
	return await new Promise<HarnessResult<T>>((resolve, reject) => {
		const child = spawn(o.bin, o.argv, {
			cwd: o.cwd,
			env: o.env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const pid = child.pid;
		if (pid !== undefined) o.livePids.add(pid);

		let timedOut = false;
		let aborted = false;
		const killGroup = (sig: NodeJS.Signals) => {
			if (pid === undefined) return;
			try {
				process.kill(-pid, sig);
			} catch {
				try {
					child.kill(sig);
				} catch {
					/* already gone */
				}
			}
		};
		const terminate = () => {
			killGroup("SIGTERM");
			const hard = setTimeout(() => killGroup("SIGKILL"), 3000);
			hard.unref();
		};
		const onAbort = () => {
			aborted = true;
			terminate();
		};
		o.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, o.timeoutMs);
		timer.unref();

		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (stderr.length < 16_000) stderr += chunk;
		});

		const reads: ReadSpan[] = [];
		let calls = 0;
		let resultRecord: Record<string, unknown> | undefined;
		let modelFromInit: string | undefined;
		let sessionId: string | undefined;

		const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) return;
			let ev: unknown;
			try {
				ev = JSON.parse(trimmed);
			} catch {
				return;
			}
			if (!isRecord(ev)) return;
			if (ev.event === "init") {
				if (typeof ev.conversation_id === "string") sessionId = ev.conversation_id;
				if (isRecord(ev.init) && typeof ev.init.model === "string") modelFromInit = ev.init.model;
				return;
			}
			if (ev.event === "step_update" && isRecord(ev.step_update)) {
				const st = ev.step_update;
				if (st.step_type === "tool" && st.state === "DONE" && isRecord(st.tool_info)) {
					const name = typeof st.tool_name === "string" ? st.tool_name : "";
					if (name === "read_file" || name === "view_file") {
						calls++;
						const params = isRecord(st.tool_info.parameters) ? st.tool_info.parameters : {};
						const rawPath = typeof params.Path === "string" ? params.Path : "";
						const rel = toRelativeWorktreePath(o.cwd, rawPath);
						if (rel) {
							const start =
								typeof params.StartLine === "number" && params.StartLine >= 1 ? Math.floor(params.StartLine) : 1;
							const endParam =
								typeof params.EndLine === "number" && params.EndLine >= start ? Math.floor(params.EndLine) : undefined;
							const span = resolveReadSpan(start, endParam, st.tool_info.output);
							if (span) reads.push({ path: rel, start: span.start, end: span.end });
							o.onRead?.(rel);
						}
					} else if (name === "grep_search" || name === "find_by_name" || name === "list_dir") {
						calls++;
					}
				}
				return;
			}
			if (ev.event === "result" && isRecord(ev.result)) {
				resultRecord = ev.result;
				if (typeof ev.result.conversation_id === "string") sessionId = ev.result.conversation_id;
			}
		});

		const cleanup = () => {
			clearTimeout(timer);
			o.signal?.removeEventListener("abort", onAbort);
			rl.close();
			if (pid !== undefined) o.livePids.delete(pid);
		};

		child.on("error", (err) => {
			cleanup();
			if (aborted) {
				reject(o.signal?.reason instanceof Error ? o.signal.reason : new Error("aborted"));
				return;
			}
			resolve({
				status: "unavailable",
				failureKind: "other",
				detail: `failed to spawn ${o.bin}: ${errorMessage(err)}`,
			});
		});

		child.on("close", (code) => {
			cleanup();
			if (aborted || o.signal?.aborted) {
				reject(o.signal?.reason instanceof Error ? o.signal.reason : new Error("aborted"));
				return;
			}
			const denied = Array.isArray(resultRecord?.denied_actions) && resultRecord.denied_actions.length > 0;
			const errField = typeof resultRecord?.error === "string" ? resultRecord.error : "";
			const finishedReason = typeof resultRecord?.finished_reason === "string" ? resultRecord.finished_reason : "";
			const errorSignal = [errField, finishedReason, stderr].filter(Boolean).join(" ").trim();

			if (timedOut) {
				resolve({
					status: "failed",
					failureKind: "timeout",
					detail: `agy timed out after ${Math.round(o.timeoutMs / 1000)}s`,
				});
				return;
			}

			if (resultRecord?.status === "ERROR" || code !== 0) {
				const cliTimedOut =
					Date.now() - startedAt >= o.printTimeoutMs - 1000 && /timeout|timed?\s*out|deadline/i.test(errorSignal);
				const kind = mapFailureKind(errorSignal, denied, cliTimedOut);
				const retryAt = kind === "rate_limit" ? retryAfterHint(errorSignal, Date.now()) : undefined;
				resolve({
					status: kind === "auth" || kind === "billing" ? "unavailable" : "failed",
					failureKind: kind,
					detail: `agy failed (exit ${code ?? "?"}): ${errorSignal.slice(0, 300) || "no error detail"}`,
					...(retryAt !== undefined ? { retryAt } : {}),
				});
				return;
			}

			let candidate: unknown = resultRecord?.structured_output;
			if (candidate === undefined && typeof resultRecord?.response === "string" && resultRecord.response.trim()) {
				try {
					candidate = JSON.parse(resultRecord.response);
				} catch {
					/* fall through to schema error */
				}
			}

			if (candidate === undefined) {
				const kind = denied ? "denied_action" : mapFailureKind(errorSignal, false, false);
				const why = denied
					? `agy blocked by tool permission (${JSON.stringify(resultRecord?.denied_actions).slice(0, 160)})`
					: errorSignal || "agy returned no structured_output";
				resolve({
					status: "failed",
					failureKind: kind === "other" ? "schema" : kind,
					detail: why.slice(0, 300),
				});
				return;
			}

			const parsed = o.schema.safeParse(candidate);
			if (!parsed.success) {
				resolve({
					status: "failed",
					failureKind: "schema",
					detail: `agy structured_output failed schema validation: ${parsed.error.message.slice(0, 300)}`,
				});
				return;
			}

			const usage = isRecord(resultRecord?.usage) ? resultRecord.usage : {};
			const tokens = typeof usage.total_tokens === "number" ? usage.total_tokens : 0;
			resolve({
				status: "done",
				data: parsed.data,
				harness: "agy",
				model: modelFromInit ?? o.modelLabel,
				tokens,
				reads,
				tracksReads: true,
				calls,
				...(sessionId ? { sessionId } : {}),
			});
		});

		child.stdin.on("error", () => undefined);
		try {
			const line = JSON.stringify({ event: "user", message: { content: o.prompt } });
			child.stdin.write(`${line}\n`);
			child.stdin.end();
		} catch (e: unknown) {
			terminate();
			cleanup();
			resolve({ status: "failed", failureKind: "other", detail: `agy stdin write failed: ${errorMessage(e)}` });
		}
	});
}
