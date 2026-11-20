/**
 * Funnel stage 1: native `ocr review` (OCR's own planner, rule groups, reviewers and post-filter) on the configured
 * model. The rule file comes from BASE (or an empty one), so a PR can't change its own rules.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { exec, tail } from "../scanners/types.ts";
import type { Finding, Severity } from "./finding.ts";

export type OcrReviewOutcome = {
	status: "done" | "partial" | "failed";
	detail?: string;
	/** The model's usage limit cut the review short; callers retry later instead of trusting a partial result. */
	quota?: boolean;
	findings: Finding[];
	tokens: number;
	seconds: number;
};

export type OcrComment = {
	path: string;
	start_line: number;
	end_line?: number;
	content: string;
	severity?: string;
	category?: string;
	existing_code?: string;
	suggestion?: string;
};

const SEVERITY: Record<string, Severity> = {
	critical: "critical",
	high: "high",
	major: "high",
	medium: "medium",
	minor: "low",
	low: "low",
	info: "low",
};

export async function ocrReview(a: {
	bin: string;
	worktree: string;
	from: string;
	to: string;
	model?: string;
	effort?: string;
	baseRuleJson?: string;
	exclude: readonly string[];
	scratch: string;
	background?: string;
	concurrency?: number;
	timeoutMin?: number;
}): Promise<OcrReviewOutcome> {
	const t0 = Date.now();
	await fs.mkdir(a.scratch, { recursive: true });
	const rule = join(a.scratch, "ocr-review-rule.json");
	await fs.writeFile(rule, a.baseRuleJson ?? JSON.stringify({ rules: [] }));
	const timeoutMin = a.timeoutMin ?? 25;
	const argv = [
		"review",
		"--repo",
		a.worktree,
		"--from",
		a.from,
		"--to",
		a.to,
		"--format",
		"json",
		"--audience",
		"agent",
		"--concurrency",
		String(a.concurrency ?? 4),
		"--timeout",
		String(timeoutMin),
		"--rule",
		rule,
		...(a.model ? ["--model", a.model] : []),
		...(a.effort ? ["--effort", a.effort] : []),
		...(a.exclude.length ? ["--exclude", a.exclude.join(",")] : []),
		...(a.background ? ["--background", a.background.slice(0, 4000)] : []),
	];
	// session-id routes each OCR conversation to one ChatGPT backend so its growing prefix stays cached (OCR issue
	// #1845 / PR #1944, unmerged as of 1.13.13). Measured on one PR: 12% → 89% cached input. OCR merges env headers
	// into extra_headers, where {ocr_session_key} expands per conversation; harmless on the API route.
	const r = await exec(a.bin, argv, {
		cwd: a.worktree,
		timeoutMs: timeoutMin > 0 ? (timeoutMin + 5) * 60_000 : 6 * 3600_000,
		env: { OCR_LLM_EXTRA_HEADERS: process.env.OCR_LLM_EXTRA_HEADERS ?? "session-id={ocr_session_key}" },
	});
	const seconds = Math.round((Date.now() - t0) / 1000);
	let d: { status?: string; comments?: OcrComment[]; summary?: { total_tokens?: number } };
	try {
		d = JSON.parse(r.stdout);
	} catch {
		const why = r.spawnError ?? tail(r.stderr || r.stdout);
		return { status: "failed", detail: `ocr review failed (exit ${r.code}): ${why}`, findings: [], tokens: 0, seconds };
	}
	const findings = ocrFindings(d.comments ?? []);
	const quota = /usage limit|rate limit|quota/i.test(r.stdout + r.stderr) && d.status !== "complete";
	const status = d.status === "complete" ? "done" : findings.length ? "partial" : "failed";
	return {
		status,
		...(status !== "done"
			? { detail: `ocr status ${d.status ?? "unknown"}${quota ? " (model usage limit reached)" : ""}` }
			: {}),
		...(quota ? { quota: true } : {}),
		findings,
		tokens: d.summary?.total_tokens ?? 0,
		seconds,
	};
}

/** OCR comments (CLI JSON output or session log `review_item_done` entries) as findings. */
export function ocrFindings(comments: readonly OcrComment[]): Finding[] {
	return comments.map((c) => {
		const first = c.content.split(/(?<=[.!?])\s/)[0] ?? c.content;
		const anchor = (c.existing_code ?? "")
			.split("\n")
			.map((l) => l.trim())
			.find(Boolean);
		return {
			origin: { kind: "ai", reviewer: "ocr" },
			rule: `ocr.${c.category ?? "general"}`,
			path: c.path,
			startLine: c.start_line,
			endLine: c.end_line ?? c.start_line,
			severity: SEVERITY[(c.severity ?? "").toLowerCase()] ?? "medium",
			category: c.category ?? "general",
			title: first.length > 140 ? `${first.slice(0, 137)}…` : first,
			body: c.content,
			...(c.suggestion ? { suggestion: c.suggestion } : {}),
			...(anchor ? { anchorText: anchor } : {}),
			blocking: false,
			meta: { ocrSeverity: c.severity ?? null },
		};
	});
}
