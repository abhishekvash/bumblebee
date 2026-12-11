/**
 * Live progress of a review's AI stages, for whoever is watching (the local CLI today).
 *
 *   withProgress(opts, fn)   run `fn` with a tracker; `opts.sink` gets a snapshot whenever something changes
 *   inStage(name, fn)        everything `fn` starts belongs to that stage
 *   progressPlan(total)      the current stage's job count, once it's known (it may grow: reruns are new jobs)
 *   progressJob(key, label)  a handle for one job: queued → running (→ activity) → settled, or replayed / carried
 *   progressWait(why, until) a pause for a model; returns the call that ends it
 *   progressFiles(done, n)   file progress of a stage that isn't made of jobs (OCR)
 *   opts.onTimings(t)        at the end: where the time went (per stage, per job, pauses)
 *
 * The stages only report facts; the counts, the cost so far, what's being read and the ETA are worked out here, and
 * rendering is the caller's. Progress is never durable: a rerun (after a wait or a crash) gets finished jobs back as
 * "replayed", and only jobs that ran in this process count towards the ETA and the cost. Outside `withProgress`
 * (the GitHub review task) every call is a no-op.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type StageName = "precision" | "checks" | "design" | "hunt" | "verify" | "recheck" | "consolidate" | "describe";
/** The funnel's three steps: find (stage 1), check (stage 2), merge (stage 3). */
export type StepNo = 1 | 2 | 3;
export const STEP_OF: Record<StageName, StepNo> = {
	precision: 1,
	checks: 1,
	design: 1,
	hunt: 1,
	verify: 2,
	recheck: 2,
	consolidate: 3,
	describe: 3,
};

export type JobSource = "ran" | "replayed" | "carried";
export type JobOutcome = "done" | "failed" | "unavailable";

export type StageView = {
	name: StageName;
	state: "pending" | "running" | "done" | "cached";
	/** Jobs known so far: the plan's count, or more when reruns added some. Undefined: not known yet. */
	total?: number;
	/** Jobs settled (any outcome), running (holding a model slot), failed. */
	settled: number;
	running: number;
	failed: number;
	/** Files, for a stage without jobs (OCR). */
	files?: { done: number; total?: number };
	/** Plan detail (e.g. "311 claims"). */
	note?: string;
};

export type ProgressSnapshot = {
	/** Since the review started (`opts.startedAt`). */
	elapsedMs: number;
	/** The furthest step that has started. */
	step: StepNo | null;
	stages: StageView[];
	/** The file a running job read last. */
	reading?: string;
	/** Spend of the jobs that ran in this process. */
	usd: number;
	/** Jobs that came back finished instead of running: from an earlier run of this review, or the one it replaces. */
	reused: number;
	/** Findings reported by finished stage-1 jobs (unverified: counts only). */
	candidates: number;
	wait?: { why: string; until: number };
	/** Remaining time as a range, once there's anything to go on; absent while paused or once nothing is left. */
	eta?: { lowMs: number; highMs: number };
	finished: boolean;
};

export type ProgressOptions = {
	/** Minutes per step from the review plan's estimate: the prior the ETA starts from. */
	estimate: Record<StepNo, number>;
	sink: (s: ProgressSnapshot) => void;
	startedAt?: number;
	now?: () => number;
	/** Minimum time between snapshots (default 250ms); the last change is always delivered. */
	throttleMs?: number;
	/** How often the snapshot is re-sent with nothing new, so elapsed time and the ETA move (default 1s; 0: never). */
	tickMs?: number;
	/** Where the time went, once `fn` is over (finished, stopped or failed). */
	onTimings?: (t: ProgressTimings) => void;
};

export type JobHandle = {
	/** Holding a model slot now. */
	running: () => void;
	/** Not any more: waiting for a model (a cooldown) before it runs again. */
	waiting: () => void;
	/** A file it read (or searched). */
	activity: (path: string) => void;
	settle: (outcome: JobOutcome, o?: { source?: JobSource; usd?: number; findings?: number }) => void;
};

type Job = {
	state: "queued" | "running" | "settled";
	outcome?: JobOutcome;
	source?: JobSource;
	usd: number;
	findings: number;
	/** When it was created, first held a slot, last started running, and settled (ms, the tracker's clock). */
	createdAt: number;
	firstRunAt?: number;
	runningSince?: number;
	endedAt?: number;
	/** Time spent holding a slot, summed over its runs. */
	runMs: number;
	/** Times it gave its slot back to wait for a model. */
	waits: number;
};

/** Where a review's time went: per stage and per job, in ms since the review started. */
export type ProgressTimings = {
	totalMs: number;
	stages: {
		name: StageName;
		state: StageView["state"];
		startMs?: number;
		endMs?: number;
		/** Jobs, and how many ran here, came back finished, failed. */
		jobs: number;
		ran: number;
		reused: number;
		failed: number;
		/** Slot time summed over its jobs (more than the stage's span when jobs ran side by side). */
		slotMs: number;
	}[];
	jobs: {
		stage: StageName;
		key: string;
		source?: JobSource;
		outcome?: JobOutcome;
		/** From created to first holding a slot: queued behind other jobs, or a model's cooldown. */
		queuedMs?: number;
		runMs: number;
		waits: number;
		endMs?: number;
	}[];
	/** Pauses for a model (a rate limit's cooldown): why, when, how long. */
	pauses: { why: string; startMs: number; ms: number }[];
};
type Stage = {
	name: StageName;
	state: StageView["state"];
	startedAt?: number;
	endedAt?: number;
	planned?: number;
	note?: string;
	jobs: Map<string, Job>;
	files?: { done: number; total?: number };
};

const noop = () => undefined;
const NOOP_JOB: JobHandle = { running: noop, waiting: noop, activity: noop, settle: noop };

class Tracker {
	readonly #o: ProgressOptions;
	readonly #now: () => number;
	readonly #startedAt: number;
	readonly #stages = new Map<StageName, Stage>();
	#reading: { path: string; job: Job } | undefined;
	readonly #waits = new Set<{ why: string; until: number }>();
	readonly #pauses: ProgressTimings["pauses"] = [];
	#finished = false;
	#lastSent = 0;
	#pending: ReturnType<typeof setTimeout> | undefined;
	#ticker: ReturnType<typeof setInterval> | undefined;

	constructor(o: ProgressOptions) {
		this.#o = o;
		this.#now = o.now ?? Date.now;
		this.#startedAt = o.startedAt ?? this.#now();
		const tick = o.tickMs ?? 1000;
		if (tick > 0) {
			this.#ticker = setInterval(() => this.#send(), tick);
			this.#ticker.unref();
		}
	}

	stage(name: StageName): Stage {
		let s = this.#stages.get(name);
		if (!s) {
			s = { name, state: "pending", jobs: new Map() };
			this.#stages.set(name, s);
		}
		return s;
	}

	begin(name: StageName): void {
		const s = this.stage(name);
		if (s.state === "pending") {
			s.state = "running";
			s.startedAt = this.#now();
		}
		this.changed();
	}

	end(name: StageName, cached: boolean): void {
		const s = this.stage(name);
		s.state = cached ? "cached" : "done";
		s.endedAt = this.#now();
		this.changed(true);
	}

	job(stage: StageName, key: string): JobHandle {
		const s = this.stage(stage);
		const job: Job = { state: "queued", usd: 0, findings: 0, createdAt: this.#now(), runMs: 0, waits: 0 };
		// a rerun of the same job (a failed hunter unit's second try) replaces its entry: it's still one job, and its
		// time so far stays with it
		const prior = s.jobs.get(key);
		if (prior) {
			job.createdAt = prior.createdAt;
			job.runMs = prior.runMs + this.#ran(prior);
			job.waits = prior.waits;
			if (prior.firstRunAt !== undefined) job.firstRunAt = prior.firstRunAt;
		}
		s.jobs.set(key, job);
		this.changed();
		const stopRunning = () => {
			job.runMs += this.#ran(job);
			delete job.runningSince;
		};
		return {
			running: () => {
				if (job.state !== "running") {
					job.runningSince = this.#now();
					job.firstRunAt ??= job.runningSince;
				}
				job.state = "running";
				this.changed();
			},
			waiting: () => {
				if (job.state === "running") {
					stopRunning();
					job.state = "queued";
					job.waits++;
				}
				this.changed();
			},
			activity: (path) => {
				this.#reading = { path, job };
				this.changed();
			},
			settle: (outcome, o = {}) => {
				stopRunning();
				job.endedAt = this.#now();
				job.state = "settled";
				job.outcome = outcome;
				job.source = o.source ?? "ran";
				job.usd = o.usd ?? 0;
				job.findings = o.findings ?? 0;
				// what a finished job was reading isn't being read any more
				if (this.#reading?.job === job) this.#reading = undefined;
				this.changed(true);
			},
		};
	}

	/** How long `job` has held its slot in its current run (0 when it isn't running). */
	#ran(job: Job): number {
		return job.runningSince !== undefined ? this.#now() - job.runningSince : 0;
	}

	wait(why: string, until: number): () => void {
		const w = { why, until };
		const startedAt = this.#now();
		this.#waits.add(w);
		this.changed(true);
		return () => {
			if (!this.#waits.delete(w)) return;
			this.#pauses.push({ why, startMs: startedAt - this.#startedAt, ms: this.#now() - startedAt });
			this.changed(true);
		};
	}

	timings(): ProgressTimings {
		const at = (t: number | undefined) => (t === undefined ? {} : { startMs: t - this.#startedAt });
		const stages = [...this.#stages.values()];
		return {
			totalMs: this.#now() - this.#startedAt,
			stages: stages.map((s) => {
				const jobs = [...s.jobs.values()];
				return {
					name: s.name,
					state: s.state,
					...at(s.startedAt),
					...(s.endedAt !== undefined ? { endMs: s.endedAt - this.#startedAt } : {}),
					jobs: jobs.length,
					// held a slot here (a replayed or carried job never does)
					ran: jobs.filter((j) => j.firstRunAt !== undefined).length,
					reused: jobs.filter((j) => j.source === "replayed" || j.source === "carried").length,
					failed: jobs.filter((j) => j.state === "settled" && j.outcome !== "done").length,
					slotMs: jobs.reduce((n, j) => n + j.runMs + this.#ran(j), 0),
				};
			}),
			jobs: stages.flatMap((s) =>
				[...s.jobs].map(([key, j]) => ({
					stage: s.name,
					key,
					...(j.source ? { source: j.source } : {}),
					...(j.outcome ? { outcome: j.outcome } : {}),
					...(j.firstRunAt !== undefined ? { queuedMs: j.firstRunAt - j.createdAt } : {}),
					runMs: j.runMs + this.#ran(j),
					waits: j.waits,
					...(j.endedAt !== undefined ? { endMs: j.endedAt - this.#startedAt } : {}),
				})),
			),
			pauses: [...this.#pauses],
		};
	}

	/** The pause that ends last. */
	#wait(): { why: string; until: number } | undefined {
		let last: { why: string; until: number } | undefined;
		for (const w of this.#waits) if (!last || w.until > last.until) last = w;
		return last;
	}

	finish(): void {
		this.#finished = true;
		if (this.#ticker) clearInterval(this.#ticker);
		if (this.#pending) clearTimeout(this.#pending);
		this.#pending = undefined;
		this.#send();
	}

	/** Deliver a snapshot now (`urgent`) or within the throttle window. */
	changed(urgent = false): void {
		if (this.#finished) return;
		const gap = this.#now() - this.#lastSent;
		const throttle = this.#o.throttleMs ?? 250;
		if (urgent || gap >= throttle) {
			if (this.#pending) clearTimeout(this.#pending);
			this.#pending = undefined;
			this.#send();
			return;
		}
		this.#pending ??= setTimeout(() => {
			this.#pending = undefined;
			this.#send();
		}, throttle - gap);
		this.#pending.unref();
	}

	#send(): void {
		this.#lastSent = this.#now();
		try {
			this.#o.sink(this.snapshot());
		} catch {
			/* a display problem never fails the review */
		}
	}

	snapshot(): ProgressSnapshot {
		const now = this.#now();
		const stages = [...this.#stages.values()];
		const views: StageView[] = stages.map((s) => {
			const jobs = [...s.jobs.values()];
			const total = s.planned !== undefined ? Math.max(s.planned, jobs.length) : undefined;
			return {
				name: s.name,
				state: s.state,
				...(total !== undefined ? { total } : {}),
				settled: jobs.filter((j) => j.state === "settled").length,
				running: jobs.filter((j) => j.state === "running").length,
				failed: jobs.filter((j) => j.state === "settled" && j.outcome !== "done").length,
				...(s.files ? { files: { ...s.files } } : {}),
				...(s.note ? { note: s.note } : {}),
			};
		});
		const all = stages.flatMap((s) => [...s.jobs.values()]);
		const step = stages.reduce<StepNo | null>(
			(m, s) => (s.state === "pending" ? m : (Math.max(m ?? 1, STEP_OF[s.name]) as StepNo)),
			null,
		);
		const anyRunning = stages.some((s) => s.state === "running");
		const wait = this.#wait();
		const eta = wait || this.#finished ? undefined : this.#eta(now);
		return {
			elapsedMs: now - this.#startedAt,
			step,
			stages: views,
			...(this.#reading && anyRunning ? { reading: this.#reading.path } : {}),
			usd: all.reduce((n, j) => n + (j.source === "ran" ? j.usd : 0), 0),
			reused: all.filter((j) => j.source === "replayed" || j.source === "carried").length,
			candidates: stages
				.filter((s) => STEP_OF[s.name] === 1)
				.flatMap((s) => [...s.jobs.values()])
				.reduce((n, j) => n + j.findings, 0),
			...(wait ? { wait: { ...wait } } : {}),
			...(eta ? { eta } : {}),
			finished: this.#finished,
		};
	}

	/**
	 * Remaining time: the estimate's minutes per step, corrected by what this run has seen. A running step's stages
	 * project their own pace (elapsed × left ÷ done, over the jobs that ran here), weighted by how far along they are;
	 * the step takes its slowest stage (they run side by side). Steps not started yet take the estimate, scaled by how
	 * far finished steps were off it.
	 */
	#eta(now: number): { lowMs: number; highMs: number } | undefined {
		const stages = [...this.#stages.values()];
		if (!stages.some((s) => s.state !== "pending")) return undefined;
		const offBy: number[] = [];
		let remaining = 0;
		let behind = 0;
		for (const step of [1, 2, 3] as const) {
			const mine = stages.filter((s) => STEP_OF[s.name] === step);
			const started = mine.filter((s) => s.state !== "pending");
			const open = started.filter((s) => s.state === "running");
			const prior = this.#o.estimate[step] * 60_000;
			if (started.length > 0 && open.length === 0) {
				// a finished step: how far off the estimate it was (a step whose output came back stored tells nothing)
				// …and a stage whose every job came back finished ran nothing either
				const ran = started.filter(
					(s) => s.state === "done" && (s.jobs.size === 0 || [...s.jobs.values()].some((j) => j.source === "ran")),
				);
				if (ran.length && prior > 0) {
					const span = Math.max(...ran.map((s) => s.endedAt ?? now)) - Math.min(...ran.map((s) => s.startedAt ?? now));
					offBy.push(span / prior);
				}
				behind += 1;
				continue;
			}
			const pace = offBy.length ? clamp(offBy.reduce((x, y) => x + y) / offBy.length) : 1;
			if (open.length === 0) {
				remaining += prior * pace;
				continue;
			}
			const left = Math.max(0, prior * pace - (now - Math.min(...started.map((s) => s.startedAt ?? now))));
			const needs: number[] = [];
			// how far the step is: as far as its slowest stage (they all have to finish)
			let far = 1;
			let measured = false;
			for (const s of open) {
				const f = this.#fraction(s);
				if (f === undefined) continue;
				measured = true;
				far = Math.min(far, f);
				const projected = f > 0 ? ((now - (s.startedAt ?? now)) * (1 - f)) / f : left;
				needs.push((1 - f) * left + f * projected);
			}
			// side by side: the step takes as long as its slowest stage
			remaining += needs.length ? Math.max(...needs) : left;
			behind += measured ? far : 0;
		}
		if (remaining <= 0) return undefined;
		// the less of the review is behind us, the wider the range
		const spread = 0.1 + 0.3 * (1 - behind / 3);
		return { lowMs: remaining * (1 - spread), highMs: remaining * (1 + spread) };
	}

	/** How far a running stage is, over the work that runs here (jobs that came back finished don't count). */
	#fraction(s: Stage): number | undefined {
		if (s.files?.total) return Math.min(1, s.files.done / s.files.total);
		if (s.planned === undefined) return undefined;
		const jobs = [...s.jobs.values()];
		const reused = jobs.filter((j) => j.source === "replayed" || j.source === "carried").length;
		const total = Math.max(s.planned, jobs.length) - reused;
		if (total <= 0) return undefined;
		const ran = jobs.filter((j) => j.state === "settled" && j.source === "ran").length;
		return Math.min(1, ran / total);
	}
}

const clamp = (r: number) => Math.min(2, Math.max(0.5, r));

type Scope = { tracker: Tracker; stage?: StageName };
const scope = new AsyncLocalStorage<Scope>();

export async function withProgress<T>(o: ProgressOptions, fn: () => Promise<T>): Promise<T> {
	const tracker = new Tracker(o);
	try {
		return await scope.run({ tracker }, fn);
	} finally {
		tracker.finish();
		try {
			o.onTimings?.(tracker.timings());
		} catch {
			/* a report problem never fails the review */
		}
	}
}

export async function inStage<T>(name: StageName, fn: () => Promise<T>): Promise<T> {
	const cur = scope.getStore();
	if (!cur) return fn();
	cur.tracker.begin(name);
	let ok = false;
	try {
		const out = await scope.run({ tracker: cur.tracker, stage: name }, fn);
		ok = true;
		return out;
	} finally {
		// a stage that threw (a wait for a model, a cancel) isn't done: it stays as it was
		if (ok) cur.tracker.end(name, cachedMark.has(cur.tracker.stage(name)));
	}
}

/** Capture the current progress stage so callbacks from sibling async contexts attribute work to it. */
export function captureStage(): <T>(fn: () => T) => T {
	const cur = scope.getStore();
	return cur ? (fn) => scope.run(cur, fn) : (fn) => fn();
}

/** Stages whose stored output came back instead of running (see `progressCached`). */
const cachedMark = new WeakSet<object>();

/** The current stage's output came back from an earlier run of the review: nothing ran. */
export function progressCached(): void {
	const cur = scope.getStore();
	if (cur?.stage) cachedMark.add(cur.tracker.stage(cur.stage));
}

export function progressPlan(total: number, note?: string): void {
	const cur = scope.getStore();
	if (!cur?.stage) return;
	const s = cur.tracker.stage(cur.stage);
	s.planned = (s.planned ?? 0) + total;
	if (note) s.note = note;
	cur.tracker.changed();
}

export function progressJob(key: string): JobHandle {
	const cur = scope.getStore();
	if (!cur?.stage) return NOOP_JOB;
	return cur.tracker.job(cur.stage, key);
}

export function progressFiles(done: number, total?: number): void {
	const cur = scope.getStore();
	if (!cur?.stage) return;
	cur.tracker.stage(cur.stage).files = { done, ...(total !== undefined ? { total } : {}) };
	cur.tracker.changed();
}

export function progressWait(why: string, until: number): () => void {
	return scope.getStore()?.tracker.wait(why, until) ?? (() => undefined);
}
