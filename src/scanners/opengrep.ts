/**
 * SAST on changed files via opengrep with our pinned rule packs (rules/opengrep). Runs at HEAD and at
 * MERGE-BASE on the same files; only findings new at head can block ("pre-existing debt passes").
 * `nosemgrep` / `nosem` comments are disabled, so a PR can't silence its own finding; `.semgrepignore` comes from base.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { git } from "../git/workspace.ts";
import type { Finding, Severity } from "../review/finding.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rb|php|cs|rs|scala|swift|tf|yaml|yml|sh)$/;

type Result = {
	check_id: string;
	path: string;
	start: { line: number };
	end: { line: number };
	extra: { message: string; severity: string; lines?: string; metadata?: Record<string, unknown> };
};

const sev = (s: string): Severity => (s === "ERROR" ? "high" : s === "WARNING" ? "medium" : "low");

export function opengrepScanner(ruleFiles: readonly string[]): Scanner {
	return {
		name: "opengrep",
		security: true,
		applies: (ctx) => ctx.changedPaths.some((p) => CODE.test(p)),
		async run(ctx: ScanContext): Promise<ScanResult> {
			const t0 = Date.now();
			const files = ctx.changedPaths.filter((p) => CODE.test(p));
			const scan = async (root: string, targets: string[]) => {
				if (targets.length === 0) return { results: [] as Result[] };
				const args = [
					"scan",
					"--json",
					"--disable-nosem",
					"--timeout",
					"30",
					...ruleFiles.flatMap((r) => ["--config", r]),
					...targets,
				];
				const r = await exec(ctx.bin("opengrep"), args, { cwd: root, timeoutMs: 600_000, signal: ctx.signal });
				if (r.spawnError) return { error: r.spawnError };
				if (r.code !== 0 && r.code !== 1) return { error: `exit ${r.code}: ${tail(r.stderr || r.stdout)}` };
				const start = r.stdout.indexOf("{");
				if (start < 0) return { error: `no JSON output: ${tail(r.stderr)}` };
				try {
					return { results: (JSON.parse(r.stdout.slice(start)) as { results: Result[] }).results };
				} catch (e) {
					return { error: `bad JSON: ${(e as Error).message}` };
				}
			};
			// head: files that exist in the worktree
			const headTargets: string[] = [];
			for (const f of files) if (await fs.stat(join(ctx.worktree, f)).catch(() => undefined)) headTargets.push(f);
			// base: export the same paths at merge-base into scratch
			const baseRoot = join(ctx.scratch, "opengrep-base");
			const baseTargets: string[] = [];
			for (const f of headTargets) {
				const content = await git(ctx.mirror, ["show", `${ctx.mergeBase}:${f}`]).catch(() => undefined);
				if (content === undefined) continue;
				await fs.mkdir(join(baseRoot, f, ".."), { recursive: true });
				await fs.writeFile(join(baseRoot, f), content);
				baseTargets.push(f);
			}
			if (ctx.baseFiles[".semgrepignore"] !== undefined) {
				await fs.writeFile(join(baseRoot, ".semgrepignore"), ctx.baseFiles[".semgrepignore"]!).catch(() => undefined);
			}
			const [head, base] = await Promise.all([scan(ctx.worktree, headTargets), scan(baseRoot, baseTargets)]);
			const durationMs = Date.now() - t0;
			for (const s of [head, base])
				if ("error" in s)
					return {
						scanner: "opengrep",
						completion: "tool_failed",
						security: true,
						findings: [],
						durationMs,
						detail: s.error,
					};
			const key = (r: Result) => `${r.check_id}|${r.path}|${(r.extra.lines ?? "").replace(/\s+/g, " ").trim()}`;
			const baseKeys = new Map<string, number>();
			for (const r of (base as { results: Result[] }).results) baseKeys.set(key(r), (baseKeys.get(key(r)) ?? 0) + 1);
			const findings: Finding[] = [];
			for (const r of (head as { results: Result[] }).results) {
				const k = key(r);
				const preexisting = (baseKeys.get(k) ?? 0) > 0;
				if (preexisting) baseKeys.set(k, baseKeys.get(k)! - 1);
				// opengrep prefixes ids with the config path (e.g. "rules.opengrep.bumblebee.blocking.x"); keep ours stable
				const at = r.check_id.lastIndexOf("bumblebee.");
				const rule = at >= 0 ? r.check_id.slice(at) : r.check_id;
				const severity = sev(r.extra.severity);
				findings.push({
					origin: { kind: "scanner", tool: "opengrep" },
					rule,
					path: r.path,
					startLine: r.start.line,
					endLine: r.end.line,
					severity,
					category: String(r.extra.metadata?.category ?? "sast"),
					title: r.extra.message.split("\n")[0]!.slice(0, 140),
					body: `${r.extra.message}${r.extra.metadata?.cwe ? `\n\n${r.extra.metadata.cwe}` : ""}\n\nRule: \`${rule}\``,
					anchorText: r.extra.lines ?? `L${r.start.line}`,
					blocking: !preexisting && POLICIES.opengrep!.blocks({ severity, rule }),
					meta: { preexisting },
				});
			}
			return { scanner: "opengrep", completion: "ok", security: true, findings, durationMs };
		},
	};
}
