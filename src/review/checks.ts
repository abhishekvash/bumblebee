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
import { checkInstructions, reviewerInput, untrusted } from "../agents/prompts.ts";
import { runSubagent } from "../agents/subagent.ts";
import { type CheckDef, matchesAny } from "../config/repo-config.ts";
import { prDiff } from "../git/workspace.ts";
import { exportBase, regularFiles } from "../scanners/export.ts";
import { POLICIES } from "../scanners/policy.ts";
import { exec } from "../scanners/types.ts";
import { removeTree, toolDir } from "../tooluser.ts";
import { splitDiff } from "./diff-budget.ts";
import type { Finding, Severity } from "./finding.ts";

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
};

type SgMatch = {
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
	let parsed: unknown;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		return { error: `ast-grep: no JSON output: ${r.stderr.slice(-300)}` };
	}
	if (!Array.isArray(parsed)) return { error: "ast-grep: output is not an array" };
	for (const m of parsed as SgMatch[])
		if (typeof m?.file !== "string" || typeof m.range?.start?.line !== "number" || typeof m.lines !== "string")
			return { error: "ast-grep: unexpected match shape" };
	// ast-grep scans files in parallel, so its output order changes from run to run: sort, so batches and prompts are
	// the same on a rerun
	const at = (m: SgMatch) => [m.file, m.range.start.line, m.range.start.column ?? 0, m.ruleId ?? ""] as const;
	return (parsed as SgMatch[]).sort((x, y) => {
		const [a, b] = [at(x), at(y)];
		return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1] || a[2] - b[2] || a[3].localeCompare(b[3]);
	});
}

/** A short digest of a check job's input, for its durable key. */
const jobKey = (job: { diff: string; hits: readonly SgMatch[] }) =>
	createHash("sha256")
		.update(job.diff)
		.update("\0")
		.update(
			job.hits.map((h) => `${h.ruleId ?? ""}|${h.file}|${h.range.start.line}|${h.range.start.column ?? 0}`).join("\n"),
		)
		.digest("hex")
		.slice(0, 12);

/** Structural matches listed in one prompt; more are examined in further prompts. */
const HITS_PER_PROMPT = 200;
/** One check prompt's diff; the room a full match list takes is set aside when there are matches. */
const CHECK_DIFF_BUDGET = 120_000;
const HIT_LIST_BUDGET = 50_000;

export async function runChecks(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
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
	},
	context: Context,
): Promise<ChecksOutcome> {
	const out: ChecksOutcome = {
		findings: [],
		ran: [],
		failed: [],
		failedBlocking: [],
		tokens: 0,
		usd: 0,
		ranOrigins: [],
		coverage: {},
	};
	toolDir(a.scratch);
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
					const preexisting = (baseKeys.get(k) ?? 0) > 0;
					if (preexisting) baseKeys.set(k, baseKeys.get(k)! - 1);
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
						severity: check.severity as Severity,
						category: "check",
						title: h.message ?? `${check.name}`,
						body: `${check.instructions.split("\n\n")[0]}\n\nMatched by focused check \`${check.name}\` (${check.file}).`,
						anchorText: n > 1 ? `${h.lines} #${n}` : h.lines,
						blocking:
							!preexisting &&
							POLICIES["ast-grep"]!.blocks({
								severity: check.severity as Severity,
								rule: check.name,
								meta: { blocking: check.blocking },
							}),
						meta: { blocking: check.blocking, preexisting },
					});
				}
				out.ran.push(`${check.name} (ast-grep, ${hits.length} hit(s))`);
				out.ranOrigins.push(`check:${check.name}`);
				out.coverage![`check:${check.name}`] = headFiles;
				continue;
			}
			if (hits.length === 0) {
				out.ran.push(`${check.name} (ast-grep, 0 hits)`);
				out.ranOrigins.push(`check:${check.name}`);
				continue;
			}
		}
		if (!a.aiEnabled || a.aiSkip) {
			out.ran.push(`${check.name} (skipped: ${a.aiSkip ?? "AI disabled"})`);
			continue;
		}
		// a finished check's result is durable: a phase rerun (durable sleep, crash) must not re-read an empty binding
		const memoKey = `check-result:${check.name}`;
		const memo = await runtime.memo(memoKey, context);
		if (memo) {
			const m = memo as { findings: Finding[]; tokens: number; usd: number; ran: string };
			out.tokens += m.tokens;
			out.usd += m.usd;
			out.ran.push(m.ran);
			out.ranOrigins.push(`check:${check.name}`);
			out.findings.push(...m.findings);
			continue;
		}
		// every changed line and every structural match is examined: the diff is split into prompt-sized parts and
		// the matches into batches, one conversation per (part, batch), instead of cutting either
		const diff = await prDiff(a.mirror, a.from, a.head, files);
		const parts = splitDiff(diff, hits.length ? CHECK_DIFF_BUDGET - HIT_LIST_BUDGET : CHECK_DIFF_BUDGET);
		const jobs: { diff: string; hits: SgMatch[] }[] = [];
		// each match once, with the part whose hunks show its line (else the first part holding its file, else part 1)
		const homeOf = (h: SgMatch) => {
			const line = h.range.start.line + 1;
			const shows = parts.findIndex((x) => x.ranges[h.file]?.some(([a, b]) => line >= a && line <= b));
			return shows >= 0
				? shows
				: Math.max(
						0,
						parts.findIndex((x) => x.paths.includes(h.file)),
					);
		};
		const homes = hits.map(homeOf);
		for (const [k, part] of parts.entries()) {
			const own = hits.filter((_, i) => homes[i] === k);
			for (let i = 0; i < Math.max(1, own.length); i += HITS_PER_PROMPT)
				jobs.push({ diff: part.text, hits: own.slice(i, i + HITS_PER_PROMPT) });
		}
		const found: Finding[] = [];
		const partFailures: string[] = [];
		let tokens = 0;
		let usd = 0;
		for (const [j, job] of jobs.entries()) {
			// PR-controlled excerpts go inside an <untrusted> block; the instruction stays outside it
			const hitList = job.hits
				.map((h) => `- ${h.file}:${h.range.start.line + 1}: ${h.lines.trim().slice(0, 200)}`)
				.join("\n");
			const hitNote = job.hits.length
				? `\n\nStructural matches to examine (confirm or reject each):\n${untrusted("ast-grep matches", hitList)}`
				: "";
			const partNote =
				jobs.length > 1
					? `\n\nThis check's input is too large for one prompt, so it runs in ${jobs.length} parts; this is part ${j + 1}. Examine all of it.`
					: "";
			const r = await runSubagent(
				runtime,
				{
					// keyed by the job's content (its diff and matches), not its position: a rerun that built different
					// jobs must not get another job's memoized answer
					key: `check-${check.name}-${jobKey(job)}`,
					tier: check.model === "deep" ? "main" : "check",
					instructions: checkInstructions(check),
					input: reviewerInput({ title: a.title, body: a.body, files, diff: job.diff }) + hitNote + partNote,
					worktree: a.worktree,
					allowedPaths: new Set(files),
					maxTurns: 20,
				},
				context,
			);
			if (r.status !== "done") {
				partFailures.push(jobs.length > 1 ? `part ${j + 1}/${jobs.length}: ${r.detail}` : r.detail);
				continue;
			}
			tokens += r.usage.tokens;
			usd += r.usage.usd;
			for (const f of r.findings) {
				found.push({
					origin: { kind: "check", check: check.name, deterministic: false },
					rule: check.name,
					path: f.path,
					startLine: f.startLine,
					endLine: f.endLine,
					severity: check.severity as Severity,
					category: "check",
					title: f.title,
					body: f.body,
					...(f.suggestion ? { suggestion: f.suggestion } : {}),
					blocking: false,
				});
			}
		}
		out.tokens += tokens;
		out.usd += usd;
		if (partFailures.length) {
			// what the finished parts found still counts; the check is reported failed (not memoized, so it reruns)
			fail(partFailures.join("; ").slice(0, 400));
			out.findings.push(...found);
			continue;
		}
		const ran = `${check.name} (${found.length} finding(s)${jobs.length > 1 ? `, ${jobs.length} parts` : ""})`;
		await runtime.memo(memoKey, { findings: found, tokens, usd, ran }, context);
		out.ran.push(ran);
		out.ranOrigins.push(`check:${check.name}`);
		out.findings.push(...found);
	}
	// exported base copies and rule files are not needed after the run
	await removeTree(a.scratch).catch(() => undefined);
	return out;
}

/** Baseline key of an ast-grep hit: rule + file + normalized matched node text (line-shift stable). */
const hitKey = (h: SgMatch) => `${h.ruleId ?? ""}|${h.file}|${(h.text ?? h.lines).replace(/\s+/g, " ").trim()}`;
