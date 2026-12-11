/**
 * SAST on changed files via opengrep with our pinned rule packs (rules/opengrep). Runs at HEAD and at
 * MERGE-BASE on the same files; only findings new at head can block ("pre-existing debt passes").
 * `nosemgrep` / `nosem` comments are disabled, so a PR can't silence its own finding. Targets are passed explicitly, and
 * opengrep 2.0.0 does not apply `.semgrepignore` / `.gitignore` to explicit targets (checked), so an ignore file added by
 * the PR can't shrink head coverage; base and head scan exactly the same paths.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage } from "../core/errors.ts";
import type { Finding, Severity } from "../core/finding.ts";
import { exportBase, regularFiles } from "./export.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|java|kt|rb|php|cs|rs|scala|swift|tf|yaml|yml|sh)$/;

const PosSchema = z.object({ line: z.number(), offset: z.number().nullish() });
const ResultSchema = z.object({
	check_id: z.string(),
	path: z.string(),
	start: PosSchema,
	end: PosSchema,
	extra: z.object({
		message: z.string(),
		severity: z.string(),
		lines: z.string().nullish(),
		metadata: z.record(z.string(), z.unknown()).nullish(),
	}),
});
const ReportSchema = z.object({
	results: z.array(ResultSchema),
	errors: z
		.array(
			z.object({
				level: z.string().nullish(),
				type: z.unknown().optional(),
				path: z.string().nullish(),
				message: z.string().nullish(),
			}),
		)
		.nullish(),
});
type Result = z.infer<typeof ResultSchema>;
type Report = z.infer<typeof ReportSchema>;

export function parseOpengrepReport(raw: unknown): Report | undefined {
	const parsed = ReportSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

const SEVERITY: Record<string, Severity> = { ERROR: "high", WARNING: "medium" };
const sev = (s: string): Severity => SEVERITY[s] ?? "low";

function metaString(meta: Record<string, unknown> | null | undefined, key: string): string | undefined {
	const v = meta?.[key];
	if (typeof v === "string") return v;
	if (Array.isArray(v)) {
		const parts = v.filter((x): x is string => typeof x === "string");
		return parts.length ? parts.join(", ") : undefined;
	}
	return undefined;
}

/**
 * Analysis errors that mean a target was not (fully) analysed: timeouts, memory limits, fatal errors. Syntax errors in
 * the PR's own code (PartialParsing / Syntax error) are tolerated: opengrep still analyses what it could parse.
 */
const TOLERATED = new Set(["PartialParsing", "Syntax error", "Lexical error"]);
function analysisFailure(report: Report): string | undefined {
	for (const e of report.errors ?? []) {
		const rawType: unknown = Array.isArray(e.type) ? e.type[0] : e.type;
		const type = typeof rawType === "string" ? rawType : "";
		if (TOLERATED.has(type) && e.level !== "error") continue;
		const firstLine = (e.message ?? "").split("\n")[0] ?? "";
		return `${type || "error"}${e.path ? ` in ${e.path}` : ""}: ${firstLine.slice(0, 200)}`;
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
			const scan = async (root: string, targets: string[]): Promise<{ results: Result[] } | { error: string }> => {
				if (targets.length === 0) return { results: [] };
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
				const r = await exec(ctx.bin("opengrep"), args, {
					cwd: root,
					timeoutMs: 600_000,
					...(ctx.signal ? { signal: ctx.signal } : {}),
				});
				if (r.spawnError) return { error: r.spawnError };
				if (r.code !== 0 && r.code !== 1) return { error: `exit ${r.code}: ${tail(r.stderr || r.stdout)}` };
				const start = r.stdout.indexOf("{");
				if (start < 0) return { error: `no JSON output: ${tail(r.stderr)}` };
				let report: Report;
				try {
					const raw: unknown = JSON.parse(r.stdout.slice(start));
					report = ReportSchema.parse(raw);
				} catch (e: unknown) {
					return { error: `bad JSON: ${errorMessage(e)}` };
				}
				const failure = analysisFailure(report);
				if (failure) return { error: `incomplete analysis: ${failure}` };
				return { results: report.results };
			};
			// head: regular files inside the worktree (no symlinks out of the checkout, no directories)
			const headTargets = await regularFiles(ctx.worktree, files);
			const head = await scan(ctx.worktree, headTargets);
			if ("error" in head)
				return {
					scanner: "opengrep",
					completion: "tool_failed",
					security: true,
					findings: [],
					durationMs: Date.now() - t0,
					detail: head.error,
				};
			if (head.results.length === 0) {
				return {
					scanner: "opengrep",
					completion: "ok",
					security: true,
					findings: [],
					durationMs: Date.now() - t0,
					covered: headTargets,
				};
			}
			// Only export and scan merge-base for files that actually had head findings (avoids wasted base scan on clean PRs).
			const headTargetSet = new Set(headTargets);
			const hitTargets = [...new Set(head.results.map((r) => r.path.replace(/^\.?\/+/, "")))].filter((p) =>
				headTargetSet.has(p),
			);
			const baseRoot = join(ctx.scratch, "opengrep-base");
			const exported = await exportBase(ctx, hitTargets.length ? hitTargets : headTargets, baseRoot);
			if ("error" in exported)
				return {
					scanner: "opengrep",
					completion: "tool_failed",
					security: true,
					findings: [],
					durationMs: Date.now() - t0,
					detail: exported.error,
				};
			const base = await scan(baseRoot, exported.files);
			const durationMs = Date.now() - t0;
			if ("error" in base)
				return {
					scanner: "opengrep",
					completion: "tool_failed",
					security: true,
					findings: [],
					durationMs,
					detail: base.error,
				};
			// key on the matched span (byte offsets), not the whole display lines: editing a trailing comment on the same
			// line must not make a pre-existing hit look new
			const sources = new Map<string, Buffer | undefined>();
			const matched = async (root: string, r: Result): Promise<string> => {
				const file = join(root, r.path);
				if (!sources.has(file)) sources.set(file, await fs.readFile(file).catch(() => undefined));
				const buf = sources.get(file);
				const text =
					buf && r.start.offset != null && r.end.offset != null
						? buf.subarray(r.start.offset, r.end.offset).toString("utf8")
						: (r.extra.lines ?? "");
				return text.replace(/\s+/g, " ").trim();
			};
			const key = async (root: string, r: Result) => `${r.check_id}|${r.path}|${await matched(root, r)}`;
			const baseKeys = new Map<string, number>();
			for (const r of base.results) {
				const k = await key(baseRoot, r);
				baseKeys.set(k, (baseKeys.get(k) ?? 0) + 1);
			}
			const findings: Finding[] = [];
			const occurrences = new Map<string, number>();
			for (const r of head.results) {
				const k = await key(ctx.worktree, r);
				const baseCount = baseKeys.get(k) ?? 0;
				const preexisting = baseCount > 0;
				if (preexisting) baseKeys.set(k, baseCount - 1);
				// opengrep prefixes ids with the config path (e.g. "rules.opengrep.bumblebee.blocking.x"); keep ours stable
				const at = r.check_id.lastIndexOf("bumblebee.");
				const rule = at >= 0 ? r.check_id.slice(at) : r.check_id;
				const severity = sev(r.extra.severity);
				const confidence = metaString(r.extra.metadata, "confidence");
				const category = metaString(r.extra.metadata, "category") ?? "sast";
				const cwe = metaString(r.extra.metadata, "cwe");
				// identical hits of one rule in one file are distinct occurrences: give the 2nd, 3rd… their own identity so a
				// waiver of one does not cover a newly added copy
				const anchorText = r.extra.lines ?? `L${r.start.line}`;
				const occ = `${rule}|${r.path}|${anchorText.replace(/\s+/g, " ").trim().toLowerCase()}`;
				const n = (occurrences.get(occ) ?? 0) + 1;
				occurrences.set(occ, n);
				const titleLine = r.extra.message.split("\n")[0] ?? r.extra.message;
				findings.push({
					origin: { kind: "scanner", tool: "opengrep" },
					rule,
					path: r.path,
					startLine: r.start.line,
					endLine: r.end.line,
					severity,
					category,
					title: titleLine.slice(0, 140),
					body: `${r.extra.message}${cwe ? `\n\n${cwe}` : ""}\n\nRule: \`${rule}\``,
					anchorText: n > 1 ? `${anchorText} #${n}` : anchorText,
					blocking:
						!preexisting && POLICIES.opengrep.blocks({ severity, rule, meta: confidence ? { confidence } : {} }),
					meta: { preexisting, ...(confidence ? { confidence } : {}) },
				});
			}
			return { scanner: "opengrep", completion: "ok", security: true, findings, durationMs, covered: headTargets };
		},
	};
}
