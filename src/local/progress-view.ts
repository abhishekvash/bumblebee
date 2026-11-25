/**
 * A local review's progress on the terminal: `progressLine` turns a snapshot (src/review/progress.ts) into one line,
 * and `terminalStatus` keeps it as a live line at the bottom of a TTY (or prints it now and then to a pipe or file,
 * where a live line would only make noise).
 */
import { clockTime } from "../durable/unavailable.ts";
import type { ProgressSnapshot, StageName, StageView, StepNo } from "../review/progress.ts";
import { STEP_OF } from "../review/progress.ts";

const STEP: Record<StepNo, string> = { 1: "finding issues", 2: "checking them", 3: "merging" };
const LABEL: Record<StageName, string> = {
	ocr: "OCR",
	checks: "checks",
	design: "design",
	hunt: "hunters",
	verify: "verifier",
	recheck: "recheck",
	consolidate: "consolidator",
	describe: "overview",
};

const minutes = (ms: number) => Math.max(0, Math.round(ms / 60_000));
const clock = (ms: number) => {
	const m = Math.floor(ms / 60_000);
	return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

function stagePart(s: StageView): string {
	const name = LABEL[s.name];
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
export function progressLine(s: ProgressSnapshot, o: { timeZone?: "UTC" | "local" } = {}): string {
	const parts: string[] = [`[${clock(s.elapsedMs)}]`];
	if (s.step) {
		// a stage with nothing to do (no focused checks configured) is noise
		const stages = s.stages.filter((x) => STEP_OF[x.name] === s.step && x.total !== 0);
		parts.push(`step ${s.step}/3 ${STEP[s.step]}: ${stages.map(stagePart).join(" · ")}`);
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
		const lo = minutes(s.eta.lowMs);
		const hi = Math.max(lo, minutes(s.eta.highMs));
		facts.push(hi <= 1 ? "almost done" : lo === hi ? `~${hi}m left` : `~${lo}–${hi}m left`);
	}
	if (facts.length) parts.push(facts.join(" · "));
	if (s.reading && !s.wait) parts.push(`reading ${shortPath(s.reading)}`);
	return parts.join(" │ ");
}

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
	for (const { segment } of new Intl.Segmenter().segment(text)) {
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
			const text = `${prefix}${progressLine(s)}`;
			if (out.isTTY) {
				// a little short of the width: emoji take two columns
				clear();
				const width = Math.max(20, (out.columns ?? 120) - 3);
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
