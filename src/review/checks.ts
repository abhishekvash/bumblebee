/**
 * Focused checks from `.bumblebee/checks/*.md` (BASE branch). A check runs only when changed files match its
 * `paths`. With `rule:` (an ast-grep YAML rule file, also from base) it runs ast-grep first:
 *   - `llm: false` → the ast-grep hits are the findings (deterministic; may block when `blocking: true`);
 *   - otherwise the hits are handed to a fast-tier subagent that confirms/explains them (AI; never blocks).
 * Without `rule:` the subagent reviews the matching files against the check's instructions.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { checkInstructions, reviewerInput } from "../agents/prompts.ts";
import { runSubagent } from "../agents/subagent.ts";
import { type CheckDef, matchesAny } from "../config/repo-config.ts";
import { prDiff } from "../git/workspace.ts";
import { exec } from "../scanners/types.ts";
import { fitDiff } from "./diff-budget.ts";
import type { Finding, Severity } from "./finding.ts";

export type ChecksOutcome = {
	findings: Finding[];
	ran: string[];
	failed: string[];
	tokens: number;
	usd: number;
	ranOrigins: string[];
};

type SgMatch = {
	file: string;
	range: { start: { line: number }; end: { line: number } };
	lines: string;
	ruleId?: string;
	message?: string;
};

async function astGrep(
	ruleYaml: string,
	worktree: string,
	files: readonly string[],
	scratch: string,
	bin: string,
): Promise<SgMatch[] | { error: string }> {
	const rulePath = join(scratch, `rule-${Math.random().toString(36).slice(2)}.yml`);
	await fs.writeFile(rulePath, ruleYaml);
	const r = await exec(bin, ["scan", "--rule", rulePath, "--json=compact", ...files], {
		cwd: worktree,
		timeoutMs: 120_000,
	});
	if (r.spawnError) return { error: r.spawnError };
	try {
		return JSON.parse(r.stdout || "[]") as SgMatch[];
	} catch {
		return { error: `ast-grep: ${r.stderr.slice(-300)}` };
	}
}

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
		title: string;
		body: string;
		scratch: string;
		astGrepBin: string;
		aiEnabled: boolean;
	},
	context: Context,
): Promise<ChecksOutcome> {
	const out: ChecksOutcome = { findings: [], ran: [], failed: [], tokens: 0, usd: 0, ranOrigins: [] };
	await fs.mkdir(a.scratch, { recursive: true });
	for (const check of a.checks) {
		const files = a.deltaPaths.filter((p) => matchesAny(p, check.paths));
		if (files.length === 0) continue;
		const origin = { kind: "check" as const, check: check.name, deterministic: !!check.ruleYaml && !check.llm };
		let hits: SgMatch[] = [];
		if (check.ruleYaml) {
			const r = await astGrep(check.ruleYaml, a.worktree, files, a.scratch, a.astGrepBin);
			if ("error" in r) {
				out.failed.push(`${check.name}: ${r.error}`);
				continue;
			}
			hits = r;
			if (!check.llm) {
				for (const h of hits) {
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
						anchorText: h.lines,
						blocking: check.blocking,
						meta: { blocking: check.blocking },
					});
				}
				out.ran.push(`${check.name} (ast-grep, ${hits.length} hit(s))`);
				out.ranOrigins.push(`check:${check.name}`);
				continue;
			}
			if (hits.length === 0) {
				out.ran.push(`${check.name} (ast-grep, 0 hits)`);
				out.ranOrigins.push(`check:${check.name}`);
				continue;
			}
		}
		if (!a.aiEnabled) {
			out.ran.push(`${check.name} (skipped: AI disabled)`);
			continue;
		}
		const diff = await prDiff(a.mirror, a.from, a.head, files);
		const hitNote = hits.length
			? `\n\nStructural matches to examine (confirm or reject each):\n${hits.map((h) => `- ${h.file}:${h.range.start.line + 1}: ${h.lines.trim().slice(0, 200)}`).join("\n")}`
			: "";
		const r = await runSubagent(
			runtime,
			{
				key: `check-${check.name}`,
				tier: "check",
				instructions: checkInstructions(check),
				input: reviewerInput({ title: a.title, body: a.body, files, diff: fitDiff(diff, 120_000).text }) + hitNote,
				worktree: a.worktree,
				allowedPaths: new Set(files),
				maxTurns: 20,
			},
			context,
		);
		if (r.status !== "done") {
			out.failed.push(`${check.name}: ${r.detail}`);
			continue;
		}
		out.tokens += r.usage.tokens;
		out.usd += r.usage.usd;
		out.ran.push(`${check.name} (${r.findings.length} finding(s))`);
		out.ranOrigins.push(`check:${check.name}`);
		for (const f of r.findings) {
			out.findings.push({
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
	return out;
}
