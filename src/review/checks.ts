/**
 * Focused checks from `.bumblebee/checks/*.md` (BASE branch). A check runs only when changed files match its
 * `paths`. With `rule:` (an ast-grep YAML rule file, also from base) it runs ast-grep first:
 *   - `llm: false` → the ast-grep hits are the findings (deterministic; may block when `blocking: true`);
 *   - otherwise the hits are handed to a fast-tier subagent that confirms/explains them (AI; never blocks).
 * Without `rule:` the subagent reviews the matching files against the check's instructions.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { z } from "zod";
import { untrusted } from "../agents/prompts.ts";
import { ReportedFindingSchema } from "../agents/tools.ts";
import { type CheckDef, matchesAny } from "../config/repo-config.ts";
import { pool } from "../core/async.ts";
import type { Finding } from "../core/finding.ts";
import { must } from "../core/must.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { services } from "../runtime.ts";
import { exportBase, regularFiles } from "../scanners/export.ts";
import { POLICIES } from "../scanners/policy.ts";
import { exec } from "../scanners/types.ts";
import { removeTree, toolDir } from "../tooluser.ts";
import { homeUnit, packUnits, type ReviewPlan } from "./plan.ts";
import { progressPlan } from "./progress.ts";
import { checkInstructions, reviewerInput } from "./prompts.ts";

export type ChecksOutcome = {
	findings: Finding[];
	ran: string[];
	failed: string[];
	/** Deterministic `blocking: true` checks that could not run; the gate treats them as incomplete (fail closed). */
	failedBlocking: { name: string; detail: string }[];
	tokens: number;
	usd: number;
	ranOrigins: string[];
	/** Deterministic checks: the paths each one actually scanned this run (only those can have hits marked fixed). */
	coverage?: Record<string, string[]>;
	/** `partial` when an LLM check job failed (after one retry); its units are named in the coverage line. */
	status?: "done" | "partial";
	/** LLM checks that ran but didn't read every unit they should have (detail for the coverage line). */
	incomplete?: string[];
	/** Per LLM check origin (`check:<name>`): per plan unit index, read or the failure. */
	reads?: Record<string, Record<number, { done: true } | { failed: string }>>;
	/** Rule-backed LLM checks: the files ast-grep scanned this run (a hitless file counts as re-read). */
	scanned?: Record<string, string[]>;
	/** LLM checks: the matching files their units hold (what a coverage gap names). */
	matched?: Record<string, string[]>;
};

export type CheckJob = {
	units: number[];
	paths: string[];
	diff: string;
	hits: SgMatch[];
	result?: { tokens: number; usd: number; findings: Finding[] } | { failed: string };
};
export type CheckState = {
	check: CheckDef;
	files: string[];
	expected: number[];
	jobs: CheckJob[];
	skippedFiles: number;
	unplacedHits: number;
};

const CheckFindingsSchema = z.object({
	findings: z.array(ReportedFindingSchema).default([]),
});

const SgMatchSchema = z.object({
	file: z.string(),
	range: z.object({
		start: z.object({ line: z.number(), column: z.number().optional() }),
		end: z.object({ line: z.number() }),
	}),
	text: z.string().optional(),
	lines: z.string(),
	ruleId: z.string().optional(),
	message: z.string().optional(),
});

export type SgMatch = {
	file: string;
	range: { start: { line: number; column?: number }; end: { line: number } };
	/** The matched node's own text (ast-grep `text`): the baseline key, so an edit elsewhere on the line doesn't count. */
	text?: string;
	lines: string;
	ruleId?: string;
	message?: string;
};

async function astGrep(
	ruleYaml: string,
	root: string,
	files: readonly string[],
	scratch: string,
	bin: string,
	signal?: AbortSignal,
): Promise<SgMatch[] | { error: string }> {
	if (files.length === 0) return [];
	const rulePath = join(scratch, `rule-${Math.random().toString(36).slice(2)}.yml`);
	await fs.writeFile(rulePath, ruleYaml);
	// `--`: PR-controlled file names are operands, never options
	const r = await exec(bin, ["scan", "--rule", rulePath, "--json=compact", "--", ...files], {
		cwd: root,
		timeoutMs: 120_000,
		...(signal ? { signal } : {}),
	});
	if (r.spawnError) return { error: r.spawnError };
	// ast-grep 0.51: 0 = scanned, 1 = scanned and found error-severity matches; anything else (8 = bad rule) failed
	if (r.code !== 0 && r.code !== 1) return { error: `ast-grep exit ${r.code}: ${r.stderr.slice(-300)}` };
	let raw: unknown;
	try {
		raw = JSON.parse(r.stdout);
	} catch {
		return { error: `ast-grep: no JSON output: ${r.stderr.slice(-300)}` };
	}
	if (!Array.isArray(raw)) return { error: "ast-grep: output is not an array" };
	const parsed = z.array(SgMatchSchema).safeParse(raw);
	if (!parsed.success) return { error: "ast-grep: unexpected match shape" };
	// ast-grep scans files in parallel, so its output order changes from run to run: sort, so batches and prompts are
	// the same on a rerun
	const matches: SgMatch[] = parsed.data.map((m) => ({
		file: m.file,
		range: {
			start: {
				line: m.range.start.line,
				...(m.range.start.column !== undefined ? { column: m.range.start.column } : {}),
			},
			end: { line: m.range.end.line },
		},
		lines: m.lines,
		...(m.text !== undefined ? { text: m.text } : {}),
		...(m.ruleId !== undefined ? { ruleId: m.ruleId } : {}),
		...(m.message !== undefined ? { message: m.message } : {}),
	}));
	const at = (m: SgMatch) => [m.file, m.range.start.line, m.range.start.column ?? 0, m.ruleId ?? ""] as const;
	return matches.sort((x, y) => {
		const [a, b] = [at(x), at(y)];
		return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || a[2] - b[2] || a[3].localeCompare(b[3]);
	});
}

/** One match as listed in a prompt (a long excerpt is cut; the path is data). */
const hitLine = (h: SgMatch) => `- ${h.file}:${h.range.start.line + 1}: ${h.lines.trim().slice(0, 200)}`.slice(0, 300);
/** Rendered matches per prompt; more are examined in further prompts over the same diff. */
const HIT_LIST_CHARS = 40_000;

export async function runChecks(
	runtime: AnyRuntime,
	a: {
		checks: readonly CheckDef[];
		worktree: string;
		mirror: string;
		from: string;
		head: string;
		deltaPaths: readonly string[];
		/**
		 * All (non-excluded) PR paths. Blocking deterministic checks run on these on every push, so a violation from an
		 * earlier push keeps blocking until fixed. Falls back to `deltaPaths`.
		 */
		prPaths?: readonly string[];
		/** Merge-base: ast-grep hits that already exist there are pre-existing and never block. */
		mergeBase?: string;
		signal?: AbortSignal;
		title: string;
		body: string;
		scratch: string;
		astGrepBin: string;
		aiEnabled: boolean;
		/** Why LLM checks don't run although AI is on (e.g. the PR is above the size ceiling). */
		aiSkip?: string;
		/** The review plan: LLM checks read its units (packed), never their own diff. */
		plan: ReviewPlan;
		/** Concurrent LLM check conversations (default from `harnesses.yml` check role concurrency). */
		parallel?: number;
	},
	context: Context,
): Promise<ChecksOutcome> {
	const coverage: Record<string, string[]> = {};
	const incomplete: string[] = [];
	const readsByCheck: Record<string, Record<number, { done: true } | { failed: string }>> = {};
	const scanned: Record<string, string[]> = {};
	const matched: Record<string, string[]> = {};
	const out: ChecksOutcome = {
		findings: [],
		ran: [],
		failed: [],
		failedBlocking: [],
		tokens: 0,
		usd: 0,
		ranOrigins: [],
		coverage,
		status: "done",
		incomplete,
		reads: readsByCheck,
		scanned,
		matched,
	};
	toolDir(a.scratch);
	try {
		const checkStates: CheckState[] = [];
		const planCtx = { mirror: a.mirror, headSha: a.head, plan: a.plan };
		// aux units (generated/lock files) are for a check whose matching files in this PR are all skipped-by-kind
		const auxPaths = new Set(a.plan.units.filter((u) => u.aux).flatMap((u) => u.paths));
		const auxFor = (c: CheckDef) => {
			const m = a.deltaPaths.filter((f) => matchesAny(f, c.paths));
			return m.length > 0 && m.every((f) => auxPaths.has(f));
		};
		for (const check of a.checks) {
			const deterministic = (!!check.rule || !!check.invalid) && !check.llm;
			const scope = deterministic && check.blocking ? (a.prPaths ?? a.deltaPaths) : a.deltaPaths;
			const files = scope.filter((p) => matchesAny(p, check.paths));
			if (files.length === 0) continue;
			const fail = (detail: string) => {
				out.failed.push(`${check.name}: ${detail}`);
				if (deterministic && check.blocking) out.failedBlocking.push({ name: check.name, detail });
			};
			// a configured rule that is missing on base (or `llm: false` without one) must not silently turn into an AI
			// check, or nothing
			if (check.invalid || (check.rule && !check.ruleYaml)) {
				fail(check.invalid ?? `rule file ${check.rule} not found on base`);
				continue;
			}
			const origin = { kind: "check" as const, check: check.name, deterministic };
			let hits: SgMatch[] = [];
			if (check.ruleYaml) {
				const headFiles = await regularFiles(a.worktree, files);
				const r = await astGrep(check.ruleYaml, a.worktree, headFiles, a.scratch, a.astGrepBin, a.signal);
				if ("error" in r) {
					fail(r.error);
					continue;
				}
				hits = r;
				if (!check.llm) {
					// hits already present at merge-base on the same file are pre-existing: shown nowhere, never blocking
					const baseKeys = new Map<string, number>();
					if (a.mergeBase) {
						const baseRoot = join(a.scratch, `base-${check.name.replace(/[^\w.-]/g, "_")}`);
						const exported = await exportBase(
							{ mirror: a.mirror, mergeBase: a.mergeBase, headSha: a.head },
							headFiles,
							baseRoot,
						);
						const base =
							"error" in exported
								? exported
								: await astGrep(check.ruleYaml, baseRoot, exported.files, a.scratch, a.astGrepBin, a.signal);
						if ("error" in base) {
							fail(`baseline: ${base.error}`);
							continue;
						}
						for (const h of base) baseKeys.set(hitKey(h), (baseKeys.get(hitKey(h)) ?? 0) + 1);
					}
					const occurrences = new Map<string, number>();
					for (const h of hits) {
						const k = hitKey(h);
						const baseCount = baseKeys.get(k) ?? 0;
						const preexisting = baseCount > 0;
						if (preexisting) baseKeys.set(k, baseCount - 1);
						// identical hits in one file are distinct occurrences (a waiver of one must not cover a new copy);
						// numbered by the whole line (the anchor), so hits on different lines keep stable fingerprints
						const lineKey = `${h.ruleId ?? ""}|${h.file}|${h.lines.replace(/\s+/g, " ").trim()}`;
						const n = (occurrences.get(lineKey) ?? 0) + 1;
						occurrences.set(lineKey, n);
						out.findings.push({
							origin,
							rule: check.name,
							path: h.file,
							startLine: h.range.start.line + 1,
							endLine: h.range.end.line + 1,
							severity: check.severity,
							category: "check",
							title: h.message ?? `${check.name}`,
							body: `${check.instructions.split("\n\n")[0]}\n\nMatched by focused check \`${check.name}\` (${check.file}).`,
							anchorText: n > 1 ? `${h.lines} #${n}` : h.lines,
							blocking:
								!preexisting &&
								POLICIES["ast-grep"].blocks({
									severity: check.severity,
									rule: check.name,
									meta: { blocking: check.blocking },
								}),
							meta: { blocking: check.blocking, preexisting },
						});
					}
					out.ran.push(`${check.name} (ast-grep, ${hits.length} hit(s))`);
					out.ranOrigins.push(`check:${check.name}`);
					coverage[`check:${check.name}`] = headFiles;
					continue;
				}
				if (hits.length === 0) {
					out.ran.push(`${check.name} (ast-grep, 0 hits)`);
					out.ranOrigins.push(`check:${check.name}`);
					// ast-grep re-read every scanned file: a finding on one that no longer matches can be possibly fixed
					scanned[`check:${check.name}`] = headFiles;
					continue;
				}
			}
			if (!a.aiEnabled || a.aiSkip) {
				out.ran.push(`${check.name} (skipped: ${a.aiSkip ?? "AI disabled"})`);
				continue;
			}
			const st = await checkJobs(planCtx, check, files, hits, auxFor(check));
			if (check.ruleYaml) scanned[`check:${check.name}`] = st.scanned;
			matched[`check:${check.name}`] = st.scanned;
			checkStates.push(st);
		}
		// every LLM check job in one pool (admission slots still cap provider concurrency); a failed job gets one more
		// try in this task before its units count as not read
		const jobs = checkStates.flatMap((st) => st.jobs.map((job, j) => ({ st, job, j })));
		progressPlan(jobs.length);
		const runJob = async ({ st, job, j }: (typeof jobs)[number]) => {
			const check = st.check;
			const hitList = job.hits.map(hitLine).join("\n");
			// PR-controlled excerpts go inside an <untrusted> block; the instruction stays outside it
			const hitNote = job.hits.length
				? `\n\nStructural matches to examine (confirm or reject each):\n${untrusted("ast-grep matches", hitList)}`
				: "";
			const partNote =
				st.jobs.length > 1
					? `\n\nThis check's input is too large for one prompt, so it runs in ${st.jobs.length} parts; this is part ${j + 1}. Examine all of it.`
					: "";
			const role = check.model === "deep" ? ("check_deep" as const) : ("check" as const);
			const instructions = checkInstructions(check);
			const input =
				reviewerInput({ title: a.title, body: a.body, files: job.paths, diff: job.diff }) + hitNote + partNote;
			const allowed = new Set(st.files);
			const normPath = (p: string) => p.replace(/^\.?\/+/, "");
			const r = await services().harnesses.run(
				runtime,
				{
					// keyed by everything the conversation reads: a rerun that built different jobs never gets this answer
					key: `check-${check.name}-${createHash("sha256").update(`${role}\0${instructions}\0${input}`).digest("hex").slice(0, 16)}`,
					role,
					instructions,
					input,
					worktree: a.worktree,
					schema: CheckFindingsSchema,
					allowedPaths: allowed,
					found: (data) => data.findings.filter((f) => allowed.has(normPath(f.path))).length,
					maxTurns: 20,
				},
				context,
			);
			job.result =
				r.status === "done"
					? {
							tokens: r.tokens,
							usd: 0,
							findings: r.data.findings
								.map((f) => ({ ...f, path: normPath(f.path) }))
								.filter((f) => allowed.has(f.path) && f.startLine >= 1 && f.endLine >= f.startLine)
								.map((f): Finding => ({
									origin: { kind: "check", check: check.name, deterministic: false },
									rule: check.name,
									path: f.path,
									startLine: f.startLine,
									endLine: f.endLine,
									severity: check.severity,
									category: "check",
									title: f.title,
									body: f.body,
									...(f.suggestion ? { suggestion: f.suggestion } : {}),
									blocking: false,
								})),
						}
					: { failed: st.jobs.length > 1 ? `part ${j + 1}/${st.jobs.length}: ${r.detail}` : r.detail };
		};
		const parallel =
			a.parallel ??
			Math.max(
				services().harnesses.resolve("check").concurrency,
				services().harnesses.resolve("check_deep").concurrency,
			);
		await pool(jobs, parallel, runJob);
		const retry = jobs.filter((x) => !x.job.result || "failed" in x.job.result);
		if (retry.length) await pool(retry, parallel, runJob);
		for (const st of checkStates) {
			const check = st.check;
			const reads: Record<number, { done: true } | { failed: string }> = {};
			const failures: string[] = [];
			let found = 0;
			for (const job of st.jobs) {
				const r = job.result;
				if (!r || "failed" in r) {
					const why = r?.failed ?? "did not run";
					failures.push(why);
					for (const k of job.units) reads[k] = { failed: why };
					continue;
				}
				out.tokens += r.tokens;
				out.usd += r.usd;
				out.findings.push(...r.findings);
				found += r.findings.length;
				for (const k of job.units) {
					const existing = reads[k];
					if (!existing || "done" in existing) reads[k] = { done: true };
				}
			}
			readsByCheck[`check:${check.name}`] = reads;
			const notes = [
				st.jobs.length > 1 ? `${st.jobs.length} parts` : "",
				st.skippedFiles ? `${st.skippedFiles} generated/lock file(s) skipped on purpose` : "",
				st.unplacedHits ? `${st.unplacedHits} match(es) in generated/lock files not examined` : "",
			].filter(Boolean);
			if (failures.length) {
				// what the finished jobs found still counts; the unread units are named in the coverage line
				out.status = "partial";
				incomplete.push(`${check.name}: ${failures.join("; ").slice(0, 300)}`);
				continue;
			}
			out.ran.push(`${check.name} (${found} finding(s)${notes.length ? `, ${notes.join(", ")}` : ""})`);
			out.ranOrigins.push(`check:${check.name}`);
		}
		return out;
	} finally {
		// exported base copies and rule files are not needed after the run (including on abort / RetryLater)
		await removeTree(a.scratch).catch(() => undefined);
	}
}

/**
 * One LLM check's jobs over the plan: the units holding its matching files (aux units only for a check aimed at
 * generated/lock files), packed up to the plan budget. A rule-backed check reads only the units holding its matches;
 * the matches go with their unit, in batches of at most HIT_LIST_CHARS rendered characters over the same diff.
 */
export async function checkJobs(
	planCtx: { mirror: string; headSha: string; plan: ReviewPlan },
	check: CheckDef,
	files: string[],
	hits: readonly SgMatch[],
	aux: boolean,
): Promise<CheckState & { scanned: string[] }> {
	const plan = planCtx.plan;
	const keep = (f: string) => matchesAny(f, check.paths);
	const holding = plan.units.flatMap((u, k) => (u.paths.some(keep) && (!u.aux || aux) ? [k] : []));
	const inUnits = new Set(holding.flatMap((k) => must(plan.units[k], `unknown unit ${k}`).paths));
	let expected = holding;
	const hitsByUnit = new Map<number, SgMatch[]>();
	let unplaced = 0;
	if (check.ruleYaml) {
		for (const h of hits) {
			const k = await homeUnit(planCtx, holding, h.file, h.range.start.line + 1);
			if (k === undefined) {
				unplaced++;
				continue;
			}
			hitsByUnit.set(k, [...(hitsByUnit.get(k) ?? []), h]);
		}
		expected = holding.filter((k) => hitsByUnit.has(k));
	}
	const state: CheckState & { scanned: string[] } = {
		check,
		files,
		expected,
		jobs: [],
		skippedFiles: files.filter((f) => !inUnits.has(f)).length,
		unplacedHits: unplaced,
		scanned: files.filter((f) => inUnits.has(f)),
	};
	for (const pack of await packUnits(planCtx, expected, keep)) {
		const packHits = pack.units.flatMap((k) => hitsByUnit.get(k) ?? []);
		const batches: SgMatch[][] = [];
		let cur: SgMatch[] = [];
		let size = 0;
		for (const h of packHits) {
			const len = hitLine(h).length + 1;
			if (cur.length && size + len > HIT_LIST_CHARS) {
				batches.push(cur);
				cur = [];
				size = 0;
			}
			cur.push(h);
			size += len;
		}
		if (cur.length || batches.length === 0) batches.push(cur);
		for (const batch of batches)
			state.jobs.push({ units: pack.units, paths: pack.paths, diff: pack.text, hits: batch });
	}
	return state;
}

/** Baseline key of an ast-grep hit: rule + file + normalized matched node text (line-shift stable). */
const hitKey = (h: SgMatch) => `${h.ruleId ?? ""}|${h.file}|${(h.text ?? h.lines).replace(/\s+/g, " ").trim()}`;
