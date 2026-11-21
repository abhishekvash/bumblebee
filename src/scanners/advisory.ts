/**
 * Advisory scanners (never block; their completion failures are notes, not gate failures). Scope rule (user decision,
 * 2026-11-20): general lint and type checking belong to the repo's own CI, so Bumblebee only runs analysis whose
 * findings need triage: zizmor (GitHub Actions workflow security).
 *   actionlint (workflow lint) is off by default; a repo can enable it with `scanners: { actionlint: true }`.
 * Each runs only on changed files of its kind, and only findings on lines that are NEW versus merge-base count:
 * pre-existing debt is filtered by re-running on the base copy of the same files and diffing by rule + line text.
 * Config/ignore files come from BASE (written into scratch), never the PR head.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Finding, Severity } from "../review/finding.ts";
import { exportBase, regularFiles } from "./export.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

type Raw = {
	rule: string;
	path: string;
	startLine: number;
	endLine: number;
	severity: Severity;
	title: string;
	body: string;
	category: string;
};

/** Normalized text of 1-based `line` in root/path; each file is read once per scan. */
function lineReader(root: string): (path: string, line: number) => Promise<string> {
	const cache = new Map<string, Promise<string[]>>();
	return async (path, line) => {
		let lines = cache.get(path);
		if (!lines) {
			lines = fs
				.readFile(join(root, path), "utf8")
				.catch(() => "")
				.then((t) => t.split("\n"));
			cache.set(path, lines);
		}
		return ((await lines)[line - 1] ?? "").replace(/\s+/g, " ").trim();
	};
}

/**
 * Generic advisory scanner: `select` picks changed files; `runOn(root, files)` returns raw findings with paths
 * relative to root. Head = the worktree; base = files exported at merge-base into scratch.
 */
function advisory(
	name: string,
	select: (p: string) => boolean,
	runOn: (ctx: ScanContext, root: string, files: string[]) => Promise<Raw[] | { error: string }>,
): Scanner {
	return {
		name,
		security: false,
		applies: (ctx) => ctx.changedPaths.some(select),
		async run(ctx): Promise<ScanResult> {
			const t0 = Date.now();
			const failed = (detail: string): ScanResult => ({
				scanner: name,
				completion: "tool_failed",
				security: false,
				findings: [],
				durationMs: Date.now() - t0,
				detail,
			});
			const headFiles = await regularFiles(ctx.worktree, ctx.changedPaths.filter(select));
			const baseRoot = join(ctx.scratch, "base");
			const exported = await exportBase(ctx, headFiles, baseRoot);
			if ("error" in exported) return failed(exported.error);
			const baseFiles = exported.files;
			const [head, base] = await Promise.all([
				runOn(ctx, ctx.worktree, headFiles),
				baseFiles.length ? runOn(ctx, baseRoot, baseFiles) : Promise.resolve([] as Raw[]),
			]);
			const durationMs = Date.now() - t0;
			if ("error" in head) return failed(head.error);
			// without a baseline every pre-existing finding would look new: report the comparison as incomplete
			if ("error" in base) return failed(`baseline: ${base.error}`);
			const baseLine = lineReader(baseRoot);
			const headLine = lineReader(ctx.worktree);
			const baseKeys = new Map<string, number>();
			for (const r of base) {
				const k = `${r.rule}|${r.path}|${await baseLine(r.path, r.startLine)}`;
				baseKeys.set(k, (baseKeys.get(k) ?? 0) + 1);
			}
			const findings: Finding[] = [];
			const occurrences = new Map<string, number>();
			for (const r of head) {
				const text = await headLine(r.path, r.startLine);
				const k = `${r.rule}|${r.path}|${text}`;
				const pre = (baseKeys.get(k) ?? 0) > 0;
				if (pre) baseKeys.set(k, baseKeys.get(k)! - 1);
				// identical hits on identical lines are distinct occurrences (own fingerprint, thread, waiver)
				const n = (occurrences.get(k) ?? 0) + 1;
				occurrences.set(k, n);
				findings.push({
					origin: { kind: "scanner", tool: name },
					rule: r.rule,
					path: r.path,
					startLine: r.startLine,
					endLine: r.endLine,
					severity: r.severity,
					category: r.category,
					title: r.title.slice(0, 140),
					body: `${r.body}\n\n<sub>${name} · advisory</sub>`,
					anchorText: `${text || `L${r.startLine}`}${n > 1 ? ` #${n}` : ""}`,
					// advisory: the versioned policy table says these never block
					blocking: !pre && (POLICIES[name]?.blocks({ severity: r.severity, rule: r.rule }) ?? false),
					meta: { preexisting: pre },
				});
			}
			return { scanner: name, completion: "ok", security: false, findings, durationMs, covered: headFiles };
		},
	};
}

/** Repo-relative path; tolerates /private/var vs /var (macOS) and tool-specific absolute forms. */
const rel = (root: string, p: string) => {
	const norm = (x: string) => x.replace(/^\/private(?=\/)/, "");
	const r = norm(root);
	const q = norm(p);
	return q.startsWith(`${r}/`) ? q.slice(r.length + 1) : q.replace(/^\.\//, "");
};

// ── actionlint (workflow correctness + some injection) ──────────────────────
const WORKFLOW = (p: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
export const actionlint = advisory("actionlint", WORKFLOW, async (ctx, root, files) => {
	if (files.length === 0) return [];
	// explicit config (base, or empty) on both sides: never discover a `.github/actionlint.yaml` added by the PR
	const cfg = await writeTmp(
		ctx,
		root,
		"actionlint.yaml",
		ctx.baseFiles[".github/actionlint.yaml"] ?? ctx.baseFiles[".github/actionlint.yml"] ?? "{}\n",
	);
	const r = await exec(
		ctx.bin("actionlint"),
		["-config-file", cfg, "-format", "{{json .}}", "-no-color", "--", ...files],
		{ cwd: root, timeoutMs: 60_000, signal: ctx.signal },
	);
	if (r.spawnError) return { error: r.spawnError };
	if (r.code !== 0 && r.code !== 1) return { error: `exit ${r.code}: ${tail(r.stderr)}` };
	type R = { message: string; filepath: string; line: number; kind: string };
	return (JSON.parse(r.stdout || "[]") as R[]).map((x) => ({
		rule: `actionlint.${x.kind}`,
		path: x.filepath,
		startLine: x.line,
		endLine: x.line,
		severity: /untrusted|injection/i.test(x.message) ? "high" : "low",
		title: x.message.split(". ")[0]!,
		body: x.message,
		category: /untrusted|injection/i.test(x.message) ? "security" : "ci",
	}));
});

// ── zizmor (workflow security) ─────────────────────────────────────────────
export const zizmor = advisory("zizmor", WORKFLOW, async (ctx, root, files) => {
	if (files.length === 0) return [];
	const r = await exec(
		ctx.bin("zizmor"),
		["--format", "json", "--offline", "--no-progress", "--no-config", "--", ...files],
		{
			cwd: root,
			timeoutMs: 120_000,
			signal: ctx.signal,
		},
	);
	if (r.spawnError) return { error: r.spawnError };
	// zizmor exits non-zero when it finds issues (10-14); >1 with empty stdout is a tool error
	if (!r.stdout.trim().startsWith("[")) return { error: `exit ${r.code}: ${tail(r.stderr)}` };
	type Loc = {
		symbolic: { key: { Local?: { given_path?: string; verbatim_path?: string } }; annotation?: string };
		concrete: { location: { start_point: { row: number }; end_point: { row: number } } };
	};
	type R = {
		ident: string;
		desc: string;
		url?: string;
		determinations: { severity: string; confidence: string };
		locations: Loc[];
	};
	const SEV: Record<string, Severity> = { High: "high", Medium: "medium" };
	const sev = (s: string): Severity => SEV[s] ?? "low";
	const out: Raw[] = [];
	for (const x of JSON.parse(r.stdout) as R[]) {
		if (x.determinations.confidence === "Low" && x.determinations.severity !== "High") continue;
		const loc = x.locations[0];
		if (!loc) continue;
		const path = loc.symbolic.key.Local?.given_path ?? loc.symbolic.key.Local?.verbatim_path ?? files[0]!;
		out.push({
			rule: `zizmor.${x.ident}`,
			path: rel(root, path),
			startLine: loc.concrete.location.start_point.row + 1,
			endLine: loc.concrete.location.end_point.row + 1,
			severity: sev(x.determinations.severity),
			title: `${x.ident}: ${x.desc}`,
			body: `${x.desc}${loc.symbolic.annotation ? ` (${loc.symbolic.annotation})` : ""}${x.url ? ` ([docs](${x.url}))` : ""}`,
			category: "ci-security",
		});
	}
	return out;
});

/** Stage a config file in scratch; head and base runs get separate copies so concurrent runs never share a file. */
async function writeTmp(ctx: ScanContext, root: string, name: string, content: string): Promise<string> {
	const dir = join(ctx.scratch, root === ctx.worktree ? "cfg-head" : "cfg-base");
	await fs.mkdir(dir, { recursive: true });
	const p = join(dir, name);
	await fs.writeFile(p, content);
	return p;
}

export const ADVISORY_SCANNERS: readonly Scanner[] = [actionlint, zizmor];

/** Advisory scanners that only run when a repo opts in (`scanners: { <name>: true }` in .bumblebee/config.yml). */
export const OPT_IN_SCANNERS: ReadonlySet<string> = new Set(["actionlint"]);
