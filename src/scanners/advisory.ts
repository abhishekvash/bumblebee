/**
 * Advisory scanners (never block; their completion failures are notes, not gate failures). Scope rule (user decision,
 * 2026-11-20): general lint and type checking belong to the repo's own CI, so Bumblebee only runs analysis whose
 * findings need triage: security, complexity, duplication.
 *   ruff (S: security rules only) for Python · zizmor (workflow security) · hadolint (Dockerfiles) ·
 *   fallow audit for JS/TS (complexity and duplication only; dead code is lint).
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
	/** The tool does its own new-vs-base attribution: skip exporting and re-running the base copy. */
	opts: { ownBaseline?: boolean } = {},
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
			const exported = opts.ownBaseline ? { files: [] } : await exportBase(ctx, headFiles, baseRoot);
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

// ── ruff (Python): flake8-bandit (S) + bugbear (B) ─────────────────────────
export const ruff = advisory(
	"ruff",
	(p) => p.endsWith(".py"),
	async (ctx, root, files) => {
		if (files.length === 0) return [];
		const cfg = ctx.baseFiles["ruff.toml"];
		const args = [
			"check",
			"--select",
			"S",
			"--output-format",
			"json",
			"--no-cache",
			"--exit-zero",
			// ignore files come from the checkout (the PR can edit .gitignore): never let them hide a changed file
			"--no-respect-gitignore",
			"--no-force-exclude",
			...(cfg !== undefined ? ["--config", await writeTmp(ctx, root, "ruff.toml", cfg)] : ["--isolated"]),
			"--",
			...files,
		];
		const r = await exec(ctx.bin("ruff"), args, { cwd: root, timeoutMs: 120_000, signal: ctx.signal });
		if (r.spawnError || r.code !== 0) return { error: r.spawnError ?? `exit ${r.code}: ${tail(r.stderr)}` };
		type R = {
			code: string;
			filename: string;
			location: { row: number };
			end_location: { row: number };
			message: string;
			url?: string;
		};
		return (JSON.parse(r.stdout || "[]") as R[]).map((x) => ({
			rule: x.code,
			path: rel(root, x.filename),
			startLine: x.location.row,
			endLine: x.end_location.row,
			severity: x.code.startsWith("S") ? "medium" : "low",
			title: `${x.code}: ${x.message}`,
			body: `${x.message}${x.url ? ` ([docs](${x.url}))` : ""}`,
			category: x.code.startsWith("S") ? "security" : "bug-risk",
		}));
	},
);

// ── hadolint (Dockerfiles) ─────────────────────────────────────────────────
export const hadolint = advisory(
	"hadolint",
	(p) => /(^|\/)(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.dockerfile$/i.test(p),
	async (ctx, root, files) => {
		const out: Raw[] = [];
		if (files.length === 0) return out;
		// always an explicit config (base, or an empty one) so a `.hadolint.yaml` added by the PR is never discovered
		const cfg = await writeTmp(ctx, root, "hadolint.yaml", ctx.baseFiles[".hadolint.yaml"] ?? "{}\n");
		for (const f of files) {
			const r = await exec(ctx.bin("hadolint"), ["--no-fail", "-f", "json", "-c", cfg, "--", f], {
				cwd: root,
				timeoutMs: 60_000,
				signal: ctx.signal,
			});
			if (r.spawnError) return { error: r.spawnError };
			// --no-fail already maps lint findings to exit 0; any other exit is an invocation or input error
			if (r.code !== 0) return { error: `exit ${r.code}: ${tail(r.stderr)}` };
			type R = { code: string; file: string; line: number; level: string; message: string };
			let parsed: R[];
			try {
				parsed = JSON.parse(r.stdout || "[]") as R[];
			} catch {
				return { error: `bad JSON: ${tail(r.stdout)}` };
			}
			for (const x of parsed)
				out.push({
					rule: x.code,
					path: f,
					startLine: x.line,
					endLine: x.line,
					severity: x.level === "error" ? "medium" : "low",
					title: `${x.code}: ${x.message}`,
					body: `${x.message} ([${x.code}](https://github.com/hadolint/hadolint/wiki/${x.code}))`,
					category: "container",
				});
		}
		return out;
	},
);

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

// ── fallow audit (JS/TS changed-files gate: dead code, complexity, duplication) ──
export const fallow = advisory(
	"fallow",
	(p) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(p) && !/\.d\.ts$/.test(p),
	async (ctx, root, files) => {
		// fallow analyses the whole project graph; only meaningful at head (root === worktree). Base copies of single
		// files have no project around them, so base runs return nothing and every head finding counts as new.
		if (root !== ctx.worktree || files.length === 0) return [];
		// explicit empty config: a fallow config added or changed by the PR must not change what is reported
		const cfg = await writeTmp(ctx, root, "fallowrc.json", "{}\n");
		const r = await exec(
			ctx.bin("fallow"),
			["audit", "--no-cache", "--format", "json", "--changed-since", ctx.mergeBase, "-c", cfg],
			{ cwd: root, timeoutMs: 300_000, signal: ctx.signal },
		);
		if (r.spawnError) return { error: r.spawnError };
		const start = r.stdout.indexOf("{");
		if (start < 0) return r.code === 0 ? [] : { error: `exit ${r.code}: ${tail(r.stderr)}` };
		let data: unknown;
		try {
			data = JSON.parse(r.stdout.slice(start));
		} catch {
			return { error: `bad JSON: ${tail(r.stdout)}` };
		}
		const out: Raw[] = [];
		const changed = new Set(files);
		// fallow audit JSON (schema 14): the gate is already new-only (`attribution.gate`); collect located issues from
		// dead_code.<kind>[] (path, line, export_name/…), complexity / duplication sections when present.
		const d = data as {
			dead_code?: Record<string, unknown>;
			complexity?: { findings?: unknown[] };
			duplication?: { clone_groups?: unknown[] };
		};
		const add = (kind: string, o: Record<string, unknown>) => {
			const path = (o.path ?? o.file) as string | undefined;
			const line = Number(o.line ?? o.start_line ?? 0);
			if (!path || !line) return;
			const p = rel(root, path);
			if (!changed.has(p)) return;
			const what = (o.export_name ?? o.member_name ?? o.name ?? o.function ?? o.symbol ?? "") as string;
			const label = kind.replace(/_/g, " ").replace(/s$/, "");
			out.push({
				rule: `fallow.${kind}`,
				path: p,
				startLine: line,
				endLine: Number(o.end_line ?? line),
				severity: "low",
				title: `${label}${what ? `: \`${what}\`` : ""}`,
				body: `fallow: ${label}${what ? ` \`${what}\`` : ""}${o.cyclomatic ? ` (cyclomatic ${o.cyclomatic})` : ""}.`,
				category: "maintainability",
			});
		};
		// dead code (unused exports, files, dependencies) is lint: the repo's CI owns it
		for (const o of d.complexity?.findings ?? [])
			if (o && typeof o === "object") add("complexity", o as Record<string, unknown>);
		for (const g of d.duplication?.clone_groups ?? [])
			for (const o of (g as { instances?: unknown[] }).instances ?? [])
				if (o && typeof o === "object") add("duplication", o as Record<string, unknown>);
		return out;
	},
	{ ownBaseline: true },
);

/** Stage a config file in scratch; head and base runs get separate copies so concurrent runs never share a file. */
async function writeTmp(ctx: ScanContext, root: string, name: string, content: string): Promise<string> {
	const dir = join(ctx.scratch, root === ctx.worktree ? "cfg-head" : "cfg-base");
	await fs.mkdir(dir, { recursive: true });
	const p = join(dir, name);
	await fs.writeFile(p, content);
	return p;
}

export const ADVISORY_SCANNERS: readonly Scanner[] = [ruff, hadolint, actionlint, zizmor, fallow];

/** Advisory scanners that only run when a repo opts in (`scanners: { <name>: true }` in .bumblebee/config.yml). */
export const OPT_IN_SCANNERS: ReadonlySet<string> = new Set(["actionlint"]);
