/**
 * Funnel stage 1: native `ocr review` (OCR's own planner, rule groups, reviewers and post-filter) on the configured
 * model. The rule file comes from BASE (or an empty one), so a PR can't change its own rules.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PIPELINE_DEFAULTS } from "../config/constants.ts";
import { ocrExcludeArg } from "../config/repo-config.ts";
import { isRecord } from "../core/errors.ts";
import type { Finding, Severity } from "../core/finding.ts";
import { exec, tail } from "../scanners/types.ts";
import { toolDir } from "../tooluser.ts";

/** OCR's own per-file account (its JSON `manifest.coverage`), keyed by path. */
export type OcrManifest = {
	terminal?: string;
	completed: string[];
	reused: string[];
	failed: { path: string; classification?: string; reason?: string }[];
	waived: string[];
	selected: string[];
	/** Present from OCR 1.13.13 (older manifests have no `excluded` list). */
	excluded?: { path: string; reason: string }[];
};

/** `ocr review --preview` (no LLM): which files OCR will review, and every exclusion with its reason. */
export type OcrPreview = Record<string, { willReview: boolean; reason?: string }>;

export type OcrReviewOutcome = {
	status: "done" | "partial" | "failed";
	/** OCR's per-file coverage, when its output carried a manifest. */
	manifest?: OcrManifest;
	/** Top-level keys of OCR's JSON envelope (pilot logging: confirms the shape without comment text). */
	envelopeKeys?: string[];
	/** The preview's per-file view (attached by the funnel's OCR stage). */
	preview?: OcrPreview;
	previewError?: string;
	detail?: string;
	/** The model's usage limit cut the review short; callers retry later instead of trusting a partial result. */
	quota?: boolean;
	/** OCR session this run resumed (its finished file groups were reused). */
	resumedFrom?: string;
	findings: Finding[];
	tokens: number;
	seconds: number;
};

const OcrCommentSchema = z
	.object({
		path: z
			.string()
			.min(1)
			.refine((p) => !p.startsWith("/") && !p.split("/").includes("..")),
		start_line: z.number().int().min(1),
		end_line: z.number().int().optional(),
		content: z.string(),
		severity: z.string().nullish(),
		category: z.string().nullish(),
		existing_code: z.string().nullish(),
		suggestion: z.string().nullish(),
	})
	.refine((c) => c.end_line === undefined || c.end_line >= c.start_line);

type OcrComment = z.infer<typeof OcrCommentSchema>;

const OcrSessionSchema = z.object({
	session_id: z.string(),
	diff_from: z.string().nullish(),
	diff_to: z.string().nullish(),
	model: z.string().nullish(),
	completed_files: z.number().nullish(),
	end_time: z.string().nullish(),
	aborted: z.boolean().nullish(),
});
export type OcrSession = z.infer<typeof OcrSessionSchema>;

export function parseOcrSessions(raw: unknown): OcrSession[] {
	if (!Array.isArray(raw)) return [];
	const out: OcrSession[] = [];
	for (const entry of raw) {
		const parsed = OcrSessionSchema.safeParse(entry);
		if (parsed.success) out.push(parsed.data);
	}
	return out;
}

const OcrEnvelopeSchema = z.object({
	status: z.string().nullish(),
	comments: z.array(z.unknown()).nullish(),
	summary: z.object({ total_tokens: z.number().nullish() }).nullish(),
	manifest: z.unknown().optional(),
});

export function parseOcrEnvelope(raw: unknown):
	| {
			readonly envelope: z.infer<typeof OcrEnvelopeSchema>;
			readonly rawRecord: Record<string, unknown>;
			readonly comments: OcrComment[];
	  }
	| undefined {
	if (!isRecord(raw)) return undefined;
	const parsed = OcrEnvelopeSchema.safeParse(raw);
	if (!parsed.success) return undefined;
	const comments: OcrComment[] = [];
	for (const entry of parsed.data.comments ?? []) {
		const c = OcrCommentSchema.safeParse(entry);
		if (c.success) comments.push(c.data);
	}
	return { envelope: parsed.data, rawRecord: raw, comments };
}

export function parseOcrPreview(raw: unknown): OcrPreview | undefined {
	if (!isRecord(raw) || !Array.isArray(raw.files)) return undefined;
	const out: OcrPreview = {};
	for (const f of raw.files) {
		if (isRecord(f) && typeof f.path === "string") {
			out[f.path] = {
				willReview: f.will_review === true,
				...(typeof f.exclude_reason === "string" ? { reason: f.exclude_reason } : {}),
			};
		}
	}
	return out;
}

const SEVERITY: Record<string, Severity> = {
	critical: "critical",
	high: "high",
	major: "high",
	medium: "medium",
	minor: "low",
	low: "low",
	info: "low",
};

export type OcrEnvOptions = {
	home?: string;
	apiKey?: string;
	extraHeaders?: string;
};

/**
 * OCR's environment. `home` (BB_OCR_HOME) selects which OCR config and auth it uses (its `~/.opencodereview`): a
 * ChatGPT login, or an `openai-responses` provider on the API key, passed through as OPENAI_RESPONSES_API_KEY.
 * Sessions live under that HOME too, so resume lookups use the same one.
 */
function ocrEnv(opts?: OcrEnvOptions): Record<string, string> {
	const env: Record<string, string> = {};
	if (opts?.home) env.HOME = opts.home;
	if (opts?.apiKey) env.OPENAI_RESPONSES_API_KEY = opts.apiKey;
	return env;
}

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
	ocrEnv?: OcrEnvOptions;
	/** Reuse an earlier OCR session for the same range and model (crash/restart recovery). Default true. */
	resume?: boolean;
	/** The review task's signal: superseding or closing the PR stops OCR. */
	signal?: AbortSignal;
}): Promise<OcrReviewOutcome> {
	const t0 = Date.now();
	const prior =
		a.resume === false
			? undefined
			: await resumableSession(a.bin, a.worktree, a.from, a.to, a.model, a.signal, a.ocrEnv);
	if (prior) {
		const r = await runOcr(a, prior);
		// OCR refuses a resume whose inputs changed (rules, provider, model, diff); then run fresh. A resume that hit
		// the usage limit is returned as is: a fresh run would hit the same limit and throw away the session's progress
		if (r.status !== "failed" || r.quota)
			return { ...r, resumedFrom: prior, seconds: Math.round((Date.now() - t0) / 1000) };
	}
	const r = await runOcr(a, undefined);
	return { ...r, seconds: Math.round((Date.now() - t0) / 1000) };
}

/**
 * The newest saved OCR session for this worktree, range and model that a crash or restart left behind: unfinished, or
 * finished within the last 2 hours (Bumblebee may have died after OCR finished but before it saved the result). An
 * older finished session is not reused, so a deliberate re-review hours later gets a fresh look. OCR keys sessions by
 * the repo's real path (on macOS /tmp is /private/tmp), so the worktree path is resolved first.
 */
export async function resumableSession(
	bin: string,
	worktree: string,
	from: string,
	to: string,
	model: string | undefined,
	signal?: AbortSignal,
	envOpts?: OcrEnvOptions,
): Promise<string | undefined> {
	const repo = await fs.realpath(worktree).catch(() => worktree);
	const r = await exec(bin, ["session", "list", "--repo", repo, "--json", "--limit", "20"], {
		cwd: worktree,
		timeoutMs: 30_000,
		env: ocrEnv(envOpts),
		...(signal ? { signal } : {}),
	});
	if (r.code !== 0) return undefined;
	try {
		const sessions = parseOcrSessions(JSON.parse(r.stdout));
		const recent = (s: { end_time?: string | null | undefined; aborted?: boolean | null | undefined }) => {
			const end = Date.parse(s.end_time ?? "");
			const unfinished = s.aborted === true || !Number.isFinite(end) || end <= 0;
			return unfinished || Date.now() - end < 2 * 3600_000;
		};
		return sessions.find(
			(s) =>
				s.diff_from === from &&
				s.diff_to === to &&
				(!model || s.model === model) &&
				(s.completed_files ?? 0) > 0 &&
				recent(s),
		)?.session_id;
	} catch {
		return undefined;
	}
}

async function runOcr(
	a: Parameters<typeof ocrReview>[0],
	resume: string | undefined,
): Promise<Omit<OcrReviewOutcome, "seconds">> {
	toolDir(a.scratch);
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
		String(a.concurrency ?? PIPELINE_DEFAULTS.ocrConcurrencySubscription),
		"--timeout",
		String(timeoutMin),
		"--rule",
		rule,
		...(a.model ? ["--model", a.model] : []),
		...(a.effort ? ["--effort", a.effort] : []),
		...ocrExcludeArg(a.exclude),
		...(a.background ? ["--background", a.background.slice(0, 4000)] : []),
		...(resume ? ["--resume", resume] : []),
	];
	// session-id routes each OCR conversation to one ChatGPT backend so its growing prefix stays cached (OCR issue
	// #1845 / PR #1944, unmerged as of 1.13.13). Measured on one PR: 12% → 89% cached input. OCR merges env headers
	// into extra_headers, where {ocr_session_key} expands per conversation; harmless on the API route.
	const r = await exec(a.bin, argv, {
		cwd: a.worktree,
		timeoutMs: timeoutMin > 0 ? (timeoutMin + 5) * 60_000 : 6 * 3600_000,
		env: {
			...ocrEnv(a.ocrEnv),
			OCR_LLM_EXTRA_HEADERS: a.ocrEnv?.extraHeaders ?? PIPELINE_DEFAULTS.ocrExtraHeaders,
		},
		...(a.signal ? { signal: a.signal } : {}),
	});
	a.signal?.throwIfAborted();
	// OCR's own status and error text only: review comments in the JSON can mention "rate limit" about the code
	const LIMIT = /usage limit|rate limit|quota|\b429\b/i;
	let limited = LIMIT.test(r.stderr);
	const fail = (why: string) => ({
		status: "failed" as const,
		detail: `ocr review failed (exit ${r.code}): ${why}${limited ? " (model usage limit reached)" : ""}`,
		...(limited ? { quota: true } : {}),
		findings: [],
		tokens: 0,
	});
	let rawJson: unknown;
	try {
		rawJson = JSON.parse(r.stdout);
	} catch {
		return fail(r.spawnError ?? tail(r.stderr || r.stdout));
	}
	const parsed = parseOcrEnvelope(rawJson);
	if (!parsed) return fail("unexpected output shape");
	const d = parsed.envelope;
	const { comments: _ignored, ...envelope } = parsed.rawRecord;
	const manifest = parseManifest(d.manifest);
	limited ||= LIMIT.test(JSON.stringify(envelope));
	const findings = ocrFindings(parsed.comments);
	const quota = limited && d.status !== "complete";
	const status = d.status === "complete" ? "done" : findings.length ? "partial" : "failed";
	return {
		status,
		...(status !== "done"
			? { detail: `ocr status ${d.status ?? "unknown"}${quota ? " (model usage limit reached)" : ""}` }
			: {}),
		...(quota ? { quota: true } : {}),
		...(manifest ? { manifest } : {}),
		envelopeKeys: Object.keys(parsed.rawRecord).sort(),
		findings,
		tokens: d.summary?.total_tokens ?? 0,
	};
}

/**
 * OCR's run manifest (`manifest` in the CLI JSON, `run_manifest` in session logs): per-file coverage. Tolerant of
 * missing parts (1.13.6 has no `excluded` list); anything unreadable gives undefined (the run status then decides).
 */
export function parseManifest(m: unknown): OcrManifest | undefined {
	if (!isRecord(m) || !isRecord(m.coverage)) return undefined;
	const c = m.coverage;
	const items = (k: string): (Record<string, unknown> & { path: string })[] => {
		const list = c[k];
		if (!Array.isArray(list)) return [];
		const out: (Record<string, unknown> & { path: string })[] = [];
		for (const item of list) {
			if (isRecord(item) && typeof item.path === "string") out.push({ ...item, path: item.path });
		}
		return out;
	};
	const paths = (k: string) => items(k).map((i) => i.path);
	return {
		...(typeof m.terminal_state === "string" ? { terminal: m.terminal_state } : {}),
		completed: paths("completed"),
		reused: paths("reused"),
		failed: items("failed").map((i) => ({
			path: i.path,
			...(typeof i.classification === "string" ? { classification: i.classification } : {}),
			...(typeof i.reason === "string" ? { reason: i.reason } : {}),
		})),
		waived: paths("waived"),
		selected: paths("selected"),
		...(Array.isArray(c.excluded)
			? {
					excluded: items("excluded").map((i) => ({
						path: i.path,
						reason: typeof i.exclude_reason === "string" ? i.exclude_reason : "unknown",
					})),
				}
			: {}),
	};
}

/** `ocr review --preview --format json`: no LLM. Its own timeout: a huge single-line file can make it slow. */
export async function ocrPreview(a: {
	bin: string;
	worktree: string;
	from: string;
	to: string;
	baseRuleJson?: string;
	exclude: readonly string[];
	scratch: string;
	ocrEnv?: OcrEnvOptions;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<OcrPreview> {
	toolDir(a.scratch);
	const rule = join(a.scratch, "ocr-preview-rule.json");
	await fs.writeFile(rule, a.baseRuleJson ?? JSON.stringify({ rules: [] }));
	const r = await exec(
		a.bin,
		[
			"review",
			"--preview",
			"--repo",
			a.worktree,
			"--from",
			a.from,
			"--to",
			a.to,
			"--format",
			"json",
			"--rule",
			rule,
			...ocrExcludeArg(a.exclude),
		],
		{
			cwd: a.worktree,
			timeoutMs: a.timeoutMs ?? 180_000,
			env: ocrEnv(a.ocrEnv),
			...(a.signal ? { signal: a.signal } : {}),
		},
	);
	a.signal?.throwIfAborted();
	if (r.code !== 0)
		throw new Error(`ocr preview failed (exit ${r.code}): ${r.spawnError ?? tail(r.stderr || r.stdout)}`);
	let raw: unknown;
	try {
		raw = JSON.parse(r.stdout);
	} catch {
		throw new Error(`ocr preview: invalid JSON output: ${tail(r.stderr || r.stdout)}`);
	}
	const out = parseOcrPreview(raw);
	if (!out) throw new Error("ocr preview: no file list");
	return out;
}

/** OCR comments (CLI JSON output or session log `review_item_done` entries) as findings. */
function ocrFindings(comments: readonly OcrComment[]): Finding[] {
	// two comments with the same title on the same code text at different lines are distinct findings: number the
	// repeats, so each gets its own fingerprint (and its own verdict, thread and suppression)
	const seen = new Map<string, number>();
	return comments.map((c) => {
		const first = c.content.split(/(?<=[.!?])\s/)[0] ?? c.content;
		const code = (c.existing_code ?? "")
			.split("\n")
			.map((l) => l.trim())
			.find(Boolean);
		const key = `${c.path}|${first}|${code ?? `L${c.start_line}`}`;
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		const anchor = code !== undefined && n > 1 ? `${code} #${n}` : code;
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
