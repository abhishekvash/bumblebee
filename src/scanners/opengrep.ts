/**
 * SAST on changed files via opengrep with our pinned rule packs (rules/opengrep). Runs at HEAD and at
 * MERGE-BASE on the same files; only findings new at head can block ("pre-existing debt passes").
 * `nosemgrep` / `nosem` comments are disabled, so a PR can't silence its own finding. Targets are passed explicitly, and
 * opengrep 2.0.0 does not apply `.semgrepignore` / `.gitignore` to explicit targets (checked), so an ignore file added by
 * the PR can't shrink head coverage; base and head scan exactly the same paths.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Finding, Severity } from "../review/finding.ts";
import { exportBase, regularFiles } from "./export.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|java|kt|rb|php|cs|rs|scala|swift|tf|yaml|yml|sh)$/;

type Pos = { line: number; offset?: number };
type Result = {
	check_id: string;
	path: string;
	start: Pos;
	end: Pos;
	extra: { message: string; severity: string; lines?: string; metadata?: Record<string, unknown> };
};
type Report = { results: Result[]; errors?: { level?: string; type?: unknown; path?: string; message?: string }[] };

const SEVERITY: Record<string, Severity> = { ERROR: "high", WARNING: "medium" };
const sev = (s: string): Severity => SEVERITY[s] ?? "low";

/**
 * Analysis errors that mean a target was not (fully) analysed: timeouts, memory limits, fatal errors. Syntax errors in
 * the PR's own code (PartialParsing / Syntax error) are tolerated: opengrep still analyses what it could parse.
 */
const TOLERATED = new Set(["PartialParsing", "Syntax error", "Lexical error"]);
function analysisFailure(report: Report): string | undefined {
	for (const e of report.errors ?? []) {
		const type = Array.isArray(e.type) ? String(e.type[0]) : String(e.type ?? "");
		if (TOLERATED.has(type) && e.level !== "error") continue;
		return `${type || "error"}${e.path ? ` in ${e.path}` : ""}: ${(e.message ?? "").split("\n")[0]!.slice(0, 200)}`;
	}
	return undefined;
}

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
					"--",
					...targets,
				];
				const r = await exec(ctx.bin("opengrep"), args, { cwd: root, timeoutMs: 600_000, signal: ctx.signal });
				if (r.spawnError) return { error: r.spawnError };
				if (r.code !== 0 && r.code !== 1) return { error: `exit ${r.code}: ${tail(r.stderr || r.stdout)}` };
				const start = r.stdout.indexOf("{");
				if (start < 0) return { error: `no JSON output: ${tail(r.stderr)}` };
				let report: Report;
				try {
					report = JSON.parse(r.stdout.slice(start)) as Report;
				} catch (e) {
					return { error: `bad JSON: ${(e as Error).message}` };
				}
				if (!Array.isArray(report.results)) return { error: "report has no results array" };
				const failure = analysisFailure(report);
				if (failure) return { error: `incomplete analysis: ${failure}` };
				return { results: report.results };
			};
			// head: regular files inside the worktree (no symlinks out of the checkout, no directories)
			const headTargets = await regularFiles(ctx.worktree, files);
			// base: export the same paths (following renames) at merge-base into scratch
			const baseRoot = join(ctx.scratch, "opengrep-base");
			const exported = await exportBase(ctx, headTargets, baseRoot);
			if ("error" in exported)
				return {
					scanner: "opengrep",
					completion: "tool_failed",
					security: true,
					findings: [],
					durationMs: Date.now() - t0,
					detail: exported.error,
				};
			const baseTargets = exported.files;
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
			// key on the matched span (byte offsets), not the whole display lines: editing a trailing comment on the same
			// line must not make a pre-existing hit look new
			const sources = new Map<string, Buffer | undefined>();
			const matched = async (root: string, r: Result): Promise<string> => {
				const file = join(root, r.path);
				if (!sources.has(file)) sources.set(file, await fs.readFile(file).catch(() => undefined));
				const buf = sources.get(file);
				const text =
					buf && r.start.offset !== undefined && r.end.offset !== undefined
						? buf.subarray(r.start.offset, r.end.offset).toString("utf8")
						: (r.extra.lines ?? "");
				return text.replace(/\s+/g, " ").trim();
			};
			const key = async (root: string, r: Result) => `${r.check_id}|${r.path}|${await matched(root, r)}`;
			const baseKeys = new Map<string, number>();
			for (const r of (base as { results: Result[] }).results) {
				const k = await key(baseRoot, r);
				baseKeys.set(k, (baseKeys.get(k) ?? 0) + 1);
			}
			const findings: Finding[] = [];
			const occurrences = new Map<string, number>();
			for (const r of (head as { results: Result[] }).results) {
				const k = await key(ctx.worktree, r);
				const preexisting = (baseKeys.get(k) ?? 0) > 0;
				if (preexisting) baseKeys.set(k, baseKeys.get(k)! - 1);
				// opengrep prefixes ids with the config path (e.g. "rules.opengrep.bumblebee.blocking.x"); keep ours stable
				const at = r.check_id.lastIndexOf("bumblebee.");
				const rule = at >= 0 ? r.check_id.slice(at) : r.check_id;
				const severity = sev(r.extra.severity);
				const confidence = typeof r.extra.metadata?.confidence === "string" ? r.extra.metadata.confidence : undefined;
				// identical hits of one rule in one file are distinct occurrences: give the 2nd, 3rd… their own identity so a
				// waiver of one does not cover a newly added copy
				const anchorText = r.extra.lines ?? `L${r.start.line}`;
				const occ = `${rule}|${r.path}|${anchorText.replace(/\s+/g, " ").trim().toLowerCase()}`;
				const n = (occurrences.get(occ) ?? 0) + 1;
				occurrences.set(occ, n);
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
					anchorText: n > 1 ? `${anchorText} #${n}` : anchorText,
					blocking: !preexisting && POLICIES.opengrep!.blocks({ severity, rule, meta: { confidence } }),
					meta: { preexisting, ...(confidence ? { confidence } : {}) },
				});
			}
			return { scanner: "opengrep", completion: "ok", security: true, findings, durationMs, covered: headTargets };
		},
	};
}
