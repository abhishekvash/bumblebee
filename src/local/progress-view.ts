/**
 * A local review's progress on the terminal: `progressLine` turns a snapshot (src/review/progress.ts) into one line,
 * and `terminalStatus` keeps it as a live line at the bottom of a TTY (or prints it now and then to a pipe or file,
 * where a live line would only make noise).
 */
import { clockTime } from "../core/time.ts";
import type { ProgressSnapshot, StageName, StageView, StepNo } from "../review/progress.ts";
import { STEP_OF } from "../review/progress.ts";

const STEP: Record<StepNo, string> = { 1: "finding issues", 2: "checking them", 3: "merging" };
export const STAGE_LABELS: Record<StageName, string> = {
	precision: "precision",
	checks: "checks",
	design: "design",
	hunt: "hunters",
	verify: "verifier",
	recheck: "recheck",
	consolidate: "consolidator",
	describe: "overview",
};

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/** Human ETA range shared by CLI `progressLine` and TUI `LiveView`. */
export function formatEta(eta: NonNullable<ProgressSnapshot["eta"]>): string {
	const lo = minutes(eta.lowMs);
	const hi = Math.max(lo, minutes(eta.highMs));
	return hi <= 1 ? "almost done" : lo === hi ? `~${hi}m left` : `~${lo}–${hi}m left`;
}
const clock = (ms: number) => {
	const m = Math.floor(ms / 60_000);
	return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

function stagePart(s: StageView): string {
	const name = STAGE_LABELS[s.name];
	if (s.state === "cached") return `${name} ✓ (stored)`;
	const failed = s.failed ? `, ${s.failed} failed` : "";
	if (s.state === "done") {
		const count = s.total !== undefined ? ` ${s.settled}/${s.total}` : "";
		return `${name}${count} ✓${failed}`;
	}
	if (s.files) return `${name} ${s.files.done}${s.files.total ? `/${s.files.total}` : ""} files`;
	if (s.total !== undefined) {
		const running = s.running ? ` (${s.running} running)` : "";
		return `${name} ${s.settled}/${s.total}${running}${failed}`;
	}
	return `${name} …`;
}

/** One line: the step, its stages, what's being read, the cost so far, the ETA (or the pause). */
export function progressLine(s: ProgressSnapshot, o: { timeZone?: "UTC" | "local"; width?: number } = {}): string {
	const parts: string[] = [`[${clock(s.elapsedMs)}]`];
	if (s.step) {
		// a stage with nothing to do (no focused checks configured) is noise; keep earlier-step stages visible while they overlap
		const currentStep = s.step;
		const stages = s.stages.filter(
			(x) =>
				x.total !== 0 && (STEP_OF[x.name] === currentStep || (STEP_OF[x.name] < currentStep && x.state === "running")),
		);
		parts.push(`step ${currentStep}/3 ${STEP[currentStep]}: ${stages.map(stagePart).join(" · ")}`);
		for (const x of stages) if (x.note) parts.push(x.note);
	}
	const facts: string[] = [];
	if (s.candidates && (s.step ?? 1) <= 2)
		facts.push(`${s.candidates} candidate${s.candidates === 1 ? "" : "s"} so far`);
	if (s.reused) facts.push(`${s.reused} reused`);
	if (s.usd >= 0.01) facts.push(`~$${s.usd.toFixed(2)}`);
	if (s.wait)
		facts.push(`paused: ${s.wait.why}, back ~${clockTime(s.wait.until, { timeZone: o.timeZone ?? "local" })}`);
	else if (s.eta) {
		facts.push(formatEta(s.eta));
	}
	if (facts.length) parts.push(facts.join(" · "));
	const line = parts.join(" │ ");
	if (!s.reading || s.wait) return line;
	// what's being read is the least important part: it goes first when the line doesn't fit
	const room = o.width === undefined ? 48 : o.width - graphemes(line) - " │ reading ".length;
	return room >= 16 ? `${line} │ reading ${shortPath(s.reading, Math.min(48, room))}` : line;
}

/**
 * A log line (pino JSON) as one line for a person: the message and its useful fields. A line that isn't JSON passes
 * through as it is.
 */
export function humanLog(line: string): string {
	let o: unknown;
	try {
		o = JSON.parse(line);
	} catch {
		return line;
	}
	if (typeof o !== "object" || o === null || Array.isArray(o)) return line;
	const r = o as Record<string, unknown>;
	// one line, no terminal escapes of its own (fields can hold PR-derived text), not too long
	const flat = (s: string, n = 300) =>
		s
			// oxlint-disable-next-line no-control-regex -- removing control characters is the point
			.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]/g, "")
			.replace(/\s+/g, " ")
			.slice(0, n);
	const level = typeof r.level === "number" ? r.level : 30;
	const icon = level >= 50 ? "✖" : level >= 40 ? "⚠" : "·";
	if (r.msg === "subagent unanswered") {
		// "hunt-d965c557a711f618", "verify-1a2b3c4d-5e6f7a8b": the job, without its hashes
		const job = typeof r.key === "string" ? flat(r.key.replace(/-[0-9a-f]{6,}/g, ""), 60) : "a model";
		const reason = typeof r.reason === "string" ? flat(r.reason, 80) : "no answer";
		const why = reason === "turn_limit" ? "ran out of turns" : `stopped early (${reason})`;
		return `${icon} ${job} conversation ${why}\n`;
	}
	const skip = new Set(["level", "time", "svc", "pid", "hostname", "msg"]);
	const fields = Object.entries(r)
		.filter(([k, v]) => !skip.has(k) && v !== undefined && v !== null)
		// an error object's detail matters: compact, cut short
		.map(([k, v]) => `${k}=${flat(typeof v === "string" ? v : JSON.stringify(v))}`);
	const msg = typeof r.msg === "string" ? flat(r.msg) : "log";
	return `${icon} ${msg}${fields.length ? ` (${fields.join(", ")})` : ""}\n`;
}

const SEGMENTER = new Intl.Segmenter();
/** Length in graphemes (an emoji is one). */
const graphemes = (s: string) => [...SEGMENTER.segment(s)].length;

function shortPath(p: string, max = 48): string {
	if (p.length <= max) return p;
	// cut at a directory boundary when there is one: "…/providers/registry.py"
	const tail = p.slice(p.length - max + 1);
	const slash = tail.indexOf("/");
	return `…${slash >= 0 ? tail.slice(slash) : tail}`;
}

/** The first `n` characters (graphemes, so an emoji is never cut in half). */
function clip(text: string, n: number): string {
	const out: string[] = [];
	for (const { segment } of SEGMENTER.segment(text)) {
		if (out.length >= n) break;
		out.push(segment);
	}
	return out.join("");
}

export type TerminalStatus = {
	/** A line that stays (it goes above the live line). */
	line(text: string): void;
	/** Raw output (a log line, newline included) that goes above the live line. */
	raw(text: string): void;
	progress(s: ProgressSnapshot): void;
	/** Clear the live line (before the report). */
	close(): void;
};

type Out = { write(s: string): unknown; isTTY?: boolean; columns?: number };

/**
 * A live status line on a TTY; elsewhere, the progress line at most once a minute or when the step changes (and
 * never the 1s ticks).
 */
export function terminalStatus(out: Out, o: { prefix?: string; plainEveryMs?: number } = {}): TerminalStatus {
	const prefix = o.prefix ?? "";
	let live = "";
	let lastPlain = 0;
	let lastStep: number | null = null;
	const clear = () => {
		if (live) out.write("\r\x1b[2K");
	};
	const draw = () => {
		if (live) out.write(live);
	};
	return {
		line(text) {
			this.raw(`${prefix}${text}\n`);
		},
		raw(text) {
			if (out.isTTY) {
				clear();
				out.write(text);
				draw();
			} else out.write(text);
		},
		progress(s) {
			// a little short of the width: emoji take two columns
			const width = Math.max(20, (out.columns ?? 120) - 3);
			const text = `${prefix}${progressLine(s, out.isTTY ? { width: width - graphemes(prefix) } : {})}`;
			if (out.isTTY) {
				clear();
				live = s.finished ? "" : clip(text, width);
				draw();
				return;
			}
			const now = Date.now();
			if (s.finished || s.step !== lastStep || now - lastPlain >= (o.plainEveryMs ?? 60_000)) {
				lastStep = s.step;
				lastPlain = now;
				out.write(`${text}\n`);
			}
		},
		close() {
			if (out.isTTY) clear();
			live = "";
		},
	};
}
