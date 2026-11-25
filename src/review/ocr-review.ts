/**
 * Funnel stage 1: native `ocr review` (OCR's own planner, rule groups, reviewers and post-filter) on the configured
 * model. The rule file comes from BASE (or an empty one), so a PR can't change its own rules.
 */
import { createReadStream, promises as fs } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { PIPELINE_DEFAULTS } from "../config/constants.ts";
import { ocrExcludeArg } from "../config/repo-config.ts";
import { isRecord } from "../core/errors.ts";
import type { Finding, Severity } from "../core/finding.ts";
import { IN_PROCESS_WAIT_MS, retryAfterHint } from "../models/admission.ts";
import { exec, tail } from "../scanners/types.ts";
import { runasHelper, toolDir } from "../tooluser.ts";
import { progressWait } from "./progress.ts";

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
	/**
	 * A per-minute rate limit (tokens or requests per minute) cut it short: it clears in seconds, so `ocrReview`
	 * resumes the session after a pause instead (and, if it keeps happening, returns what it has, without `quota`).
	 */
	throttled?: { retryInMs?: number };
	/** Still rate limited per minute after the retries: a partial result not worth keeping for another run. */
	throttledOut?: boolean;
	/** OCR session this run resumed (its finished file groups were reused). */
	resumedFrom?: string;
	findings: Finding[];
	tokens: number;
	/** OCR's model calls at list price (see `ocrUsage`); absent when its usage couldn't be read or priced. */
	usd?: number;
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
	failed_files: z.number().nullish(),
	reused_files: z.number().nullish(),
	start_time: z.string().nullish(),
	end_time: z.string().nullish(),
	/** The session's own log (JSONL): its model calls carry their token usage. */
	file_path: z.string().nullish(),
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
 * OCR's environment. `home` (BB_OCR_HOME) selects which OCR config, login and sessions it uses (its
 * `~/.opencodereview`); the API key, when set, is passed through as OPENAI_RESPONSES_API_KEY.
 */
function ocrEnv(opts?: OcrEnvOptions): Record<string, string> {
	const env: Record<string, string> = {};
	if (opts?.home) env.HOME = opts.home;
	if (opts?.apiKey) env.OPENAI_RESPONSES_API_KEY = opts.apiKey;
	return env;
}

/**
 * How OCR reaches the model, decided by the environment alone: with OPENAI_RESPONSES_API_KEY set it uses OCR's
 * built-in `openai-responses` provider on that key (API mode), whatever its own config says; without it, the
 * provider OCR is configured with (normally its ChatGPT login, `ocr auth login`).
 */
export function ocrMode(opts?: OcrEnvOptions): "api" | "login" {
	return opts?.apiKey ? "api" : "login";
}

/** The `ocr review` flags for `ocrMode`. */
function ocrProviderArgs(opts?: OcrEnvOptions): string[] {
	return ocrMode(opts) === "api" ? ["--provider", "openai-responses"] : [];
}

/**
 * API mode needs OCR's `openai-responses` provider declared in its config: `--provider` only picks among the
 * providers the config lists. Declare it in OCR's home (BB_OCR_HOME, or the one Bumblebee keeps for API mode) when
 * it isn't, keeping everything else in the file; the key itself comes from the environment, never the file.
 */
export async function ensureApiProvider(opts: OcrEnvOptions | undefined, model: string | undefined): Promise<void> {
	if (ocrMode(opts) !== "api" || !opts?.home) return;
	const dir = join(opts.home, ".opencodereview");
	const file = join(dir, "config.json");
	let cfg: Record<string, unknown> = {};
	let text: string | undefined;
	try {
		text = await fs.readFile(file, "utf8");
	} catch {
		/* no config yet: start one */
	}
	if (text !== undefined) {
		let raw: unknown;
		try {
			raw = JSON.parse(text);
		} catch {
			// a config that doesn't parse (hand-edited, mid-write) is left alone: OCR then says what's wrong with it
			return;
		}
		if (!isRecord(raw)) return;
		cfg = raw;
	}
	const providers = isRecord(cfg.providers) ? cfg.providers : {};
	if (isRecord(providers["openai-responses"])) return;
	const next = {
		...cfg,
		provider: typeof cfg.provider === "string" ? cfg.provider : "openai-responses",
		providers: { ...providers, "openai-responses": model ? { model } : {} },
	};
	// OCR runs as the tool user when one is configured (the server): its config dir is shared with that user's group
	// and the file readable by it (it holds no key); otherwise it's private. Written whole, then renamed into place
	const shared = !!runasHelper();
	if (shared) toolDir(dir);
	else await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: shared ? 0o640 : 0o600 });
	await fs.rename(tmp, file);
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
	/** The pause before resuming after a per-minute rate limit (default `throttlePause`; tests shorten it). */
	pause?: (retryInMs: number | undefined, n: number) => number;
}): Promise<OcrReviewOutcome> {
	const t0 = Date.now();
	await ensureApiProvider(a.ocrEnv, a.model);
	const prior =
		a.resume === false
			? undefined
			: await resumableSession(a.bin, a.worktree, a.from, a.to, a.model, a.signal, a.ocrEnv);
	let r: Omit<OcrReviewOutcome, "seconds"> | undefined;
	let resumedFrom: string | undefined;
	if (prior) {
		const resumed = await runOcr(a, prior);
		// OCR refuses a resume whose inputs changed (rules, provider, model, diff); then run fresh. A resume that hit
		// a limit is kept: a fresh run would hit the same limit and throw away the session's progress
		if (resumed.status !== "failed" || resumed.quota || resumed.throttled) {
			r = resumed;
			resumedFrom = prior;
		}
	}
	r ??= await runOcr(a, undefined);
	// a per-minute rate limit clears in seconds: pause, then go on: resume the session (OCR redoes only what didn't
	// finish), or run again when nothing had finished yet (a session with no finished file isn't resumable)
	let tries = 0;
	for (; r.throttled && tries < THROTTLE_RESUMES; tries++) {
		const ms = (a.pause ?? throttlePause)(r.throttled.retryInMs, tries);
		const resume = progressWait("OCR rate limited per minute", Date.now() + ms);
		try {
			await sleep(ms, undefined, a.signal ? { signal: a.signal } : {});
		} finally {
			resume();
		}
		const session = await resumableSession(a.bin, a.worktree, a.from, a.to, a.model, a.signal, a.ocrEnv);
		const next = await runOcr(a, session);
		if (session) resumedFrom = session;
		// a retry that broke down outright (no output) doesn't replace a partial result that has findings
		if (next.status === "failed" && next.findings.length === 0 && r.findings.length > 0 && !next.quota) {
			if (!next.throttled) break;
			continue;
		}
		r = next;
	}
	if (r.throttled) {
		// still throttled after the retries: what OCR has is the result (a coverage gap, not a stop for a model). It's
		// marked so it isn't kept for another run: the limit was momentary, and the session resumes cheaply
		const { throttled: _t, ...rest } = r;
		r = {
			...rest,
			throttledOut: true,
			detail: `${r.detail ?? `ocr status ${r.status}`} (tried again ${tries}×)`,
		};
	}
	return { ...r, ...(resumedFrom ? { resumedFrom } : {}), seconds: Math.round((Date.now() - t0) / 1000) };
}

/** Resumes after a per-minute rate limit before taking OCR's partial result. */
const THROTTLE_RESUMES = 3;

/** Twice what the API asked for, between 15s and 2 min, longer each time. */
export function throttlePause(retryInMs: number | undefined, n: number): number {
	const asked = retryInMs ?? 30_000;
	return Math.min(120_000, Math.max(15_000, asked * 2) * (n + 1));
}

/**
 * How OCR's error text says it was cut short: a usage limit (a plan's limit, an exhausted API quota) lasts, so the
 * review stops for it; a per-minute rate limit ("Rate limit reached … tokens per min … try again in 1.6s") clears in
 * seconds.
 */
export function ocrLimit(
	text: string,
	now = Date.now(),
): { kind: "quota" } | { kind: "throttled"; retryInMs?: number } | undefined {
	if (/insufficient_quota|exceeded your current quota|usage[ _]limit|quota[ _]exceeded/i.test(text))
		return { kind: "quota" };
	if (!/\brate[ _]limit|\b429\b|too many requests/i.test(text)) return undefined;
	// a daily cap ("requests per day (RPD)", "tokens per day (TPD)") lasts: a usage limit, not a pause
	if (/per day|\b[RT]PD\b/i.test(text)) return { kind: "quota" };
	const at = retryAfterHint(text, now);
	const retryInMs = at === undefined ? undefined : at - now;
	// a wait longer than the review sits out in process is a usage limit too
	if (retryInMs !== undefined && retryInMs > IN_PROCESS_WAIT_MS) return { kind: "quota" };
	return { kind: "throttled", ...(retryInMs !== undefined ? { retryInMs } : {}) };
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
	const sessions = await listSessions(bin, worktree, signal, envOpts);
	if (!sessions) return undefined;
	{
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
	}
}

/** OCR's sessions for the worktree's repo, newest first (undefined when OCR can't list them). */
async function listSessions(
	bin: string,
	worktree: string,
	signal?: AbortSignal,
	envOpts?: OcrEnvOptions,
): Promise<OcrSession[] | undefined> {
	const repo = await fs.realpath(worktree).catch(() => worktree);
	const r = await exec(bin, ["session", "list", "--repo", repo, "--json", "--limit", "20"], {
		cwd: worktree,
		timeoutMs: 30_000,
		env: ocrEnv(envOpts),
		...(signal ? { signal } : {}),
	});
	if (r.code !== 0) return undefined;
	try {
		return parseOcrSessions(JSON.parse(r.stdout));
	} catch {
		return undefined;
	}
}

/**
 * How many files OCR has finished (reviewed, failed or reused) in its session for `from..to`, while it runs: live
 * progress only, undefined when OCR can't say.
 */
export async function ocrFilesDone(
	bin: string,
	worktree: string,
	from: string,
	to: string,
	model: string | undefined,
	signal?: AbortSignal,
	envOpts?: OcrEnvOptions,
): Promise<number | undefined> {
	const s = (await listSessions(bin, worktree, signal, envOpts))?.find(
		(x) => x.diff_from === from && x.diff_to === to && (!model || x.model === model),
	);
	return s ? (s.completed_files ?? 0) + (s.failed_files ?? 0) + (s.reused_files ?? 0) : undefined;
}

/** Tokens OCR's model calls used, split the way a price is: uncached input, cached input, output. */
export type OcrUsage = { input: number; cacheRead: number; output: number };

/**
 * What OCR's model calls for `from..to` used, summed over its sessions that started at `since` or later (a run that
 * resumed or reran after a rate limit has more than one). OCR's result only gives a token total, and a price needs the
 * split, so this reads each session's own log (named by `session list`): its `llm_response` records carry `usage`.
 * Undefined when there's no such session or none of its records can be read; the cost line then leaves OCR out.
 */
export async function ocrUsage(
	bin: string,
	worktree: string,
	from: string,
	to: string,
	since: number,
	envOpts?: OcrEnvOptions,
): Promise<OcrUsage | undefined> {
	const files = (await listSessions(bin, worktree, undefined, envOpts))
		?.filter((s) => s.diff_from === from && s.diff_to === to && Date.parse(s.start_time ?? "") >= since - 60_000)
		.flatMap((s) => (s.file_path ? [s.file_path] : []));
	if (!files?.length) return undefined;
	const UsageSchema = z.object({
		prompt_tokens: z.number().nullish(),
		cache_read_tokens: z.number().nullish(),
		completion_tokens: z.number().nullish(),
	});
	const sum: OcrUsage = { input: 0, cacheRead: 0, output: 0 };
	let seen = 0;
	for (const file of files) {
		const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
		try {
			for await (const line of lines) {
				// the log is mostly prompts: parse only the response records
				if (!line.includes('"llm_response"')) continue;
				let rec: unknown;
				try {
					rec = JSON.parse(line);
				} catch {
					continue;
				}
				if (!isRecord(rec) || rec.type !== "llm_response") continue;
				const u = UsageSchema.safeParse(rec.usage);
				if (!u.success) continue;
				const prompt = u.data.prompt_tokens ?? 0;
				const cached = Math.min(prompt, u.data.cache_read_tokens ?? 0);
				sum.input += prompt - cached;
				sum.cacheRead += cached;
				sum.output += u.data.completion_tokens ?? 0;
				seen++;
			}
		} catch {
			// a session log that vanished or can't be read: count what the others say
		} finally {
			lines.close();
		}
	}
	return seen ? sum : undefined;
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
		...ocrProviderArgs(a.ocrEnv),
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
	let limit = ocrLimit(r.stderr);
	const limitFields = () =>
		limit?.kind === "quota"
			? { quota: true }
			: limit?.kind === "throttled"
				? { throttled: limit.retryInMs !== undefined ? { retryInMs: limit.retryInMs } : {} }
				: {};
	const limitNote = () =>
		limit?.kind === "quota" ? " (model usage limit reached)" : limit ? " (rate limited per minute)" : "";
	const fail = (why: string) => ({
		status: "failed" as const,
		detail: `ocr review failed (exit ${r.code}): ${why}${limitNote()}`,
		...limitFields(),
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
	// the envelope's status and error fields only: its manifest lists file paths (a `src/rate-limit.ts` is not a limit)
	// (but its per-file failure reasons are OCR's own words, and a usage limit anywhere outranks a per-minute one)
	const { manifest: _m, files: _f, ...statusFields } = envelope;
	const reasons = [manifest?.terminal, ...(manifest?.failed ?? []).flatMap((f) => [f.classification, f.reason])];
	const fromEnvelope = ocrLimit(JSON.stringify([statusFields, reasons]));
	if (!limit || fromEnvelope?.kind === "quota") limit = fromEnvelope ?? limit;
	const findings = ocrFindings(parsed.comments);
	// a limit only matters when it cut the review short
	if (d.status === "complete") limit = undefined;
	const status = d.status === "complete" ? "done" : findings.length ? "partial" : "failed";
	return {
		status,
		...(status !== "done" ? { detail: `ocr status ${d.status ?? "unknown"}${limitNote()}` } : {}),
		...limitFields(),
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
	/** The review's model: declared as the API provider's default when the preview is the first OCR call. */
	model?: string;
}): Promise<OcrPreview> {
	// the preview passes --provider too (API mode): the provider must be declared before OCR's first call
	await ensureApiProvider(a.ocrEnv, a.model);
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
			...ocrProviderArgs(a.ocrEnv),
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
