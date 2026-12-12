/**
 * One local review across runs: the same repository, commits and options. A run that stops (a model's limit, a
 * failure, Ctrl-C) keeps what it finished and its run id; the next run of the same review gets both back. A review
 * that finishes drops the record: running it again starts fresh, with a new id.
 *
 *   const run = openRun(dir, identity);     // or { busy: { pid } }: the same review is running elsewhere
 *   run.id, run.carried                      // the id for the worktree; what a stopped run finished
 *   run.keep(c)                              // stopping: hand `c` to the next run
 *   run.finish()                             // finished: forget the review
 *   run.close()                              // always: release the lock
 *
 * Only one process runs a given review at a time (a lock file holding its pid; a dead pid's lock is taken over), so
 * two runs never share a worktree.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { errorCode, isRecord } from "../core/errors.ts";
import type { Carried } from "../durable/carry.ts";
import type { LocalReviewScope } from "./types.ts";

export type RunIdentity = {
	path: string;
	head: string;
	base: string;
	ai: boolean;
	force: boolean;
	scope?: LocalReviewScope;
	policySha?: string;
	/** Whatever else decides the output (models, modes), serialized: another setting is another review. */
	settings?: string;
};

export type RunMeta = {
	repoPath: string;
	headRef: string;
	baseRef: string;
	headSha: string;
	parentSha?: string;
	policyBaseRef?: string;
	scope: LocalReviewScope;
	ai: boolean;
	design: boolean;
	includeUntracked: boolean;
	force: boolean;
	updatedAt: number;
	finishedJobs: number;
};

export type ResumeParams = {
	repoPath: string;
	base?: string;
	head?: string;
	scope: LocalReviewScope;
	ai: boolean;
	design: boolean;
	force: boolean;
	includeUntracked: boolean;
};

export type PendingRunInfo = {
	key: string;
	id: string;
	activePid?: number;
	meta?: RunMeta;
	hasCarry: boolean;
	updatedAt: number;
};

export type LocalRun = {
	readonly id: string;
	readonly key: string;
	readonly carried: Carried | undefined;
	keep(c: Carried): void;
	finish(): void;
	close(): void;
};

/** A stopped committed review is picked up for a week; WIP snapshots expire after 24 hours. */
const MAX_AGE_MS = 7 * 24 * 3600_000;
const MAX_WIP_AGE_MS = 24 * 3600_000;

export function openRun(
	dir: string,
	who: RunIdentity,
	now = Date.now(),
	meta?: Omit<RunMeta, "updatedAt" | "finishedJobs">,
): LocalRun | { busy: { pid: number } } {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const key = createHash("sha256")
		.update(
			JSON.stringify([
				who.path,
				who.head,
				who.base,
				who.ai,
				who.force,
				who.scope ?? "committed",
				who.policySha ?? "",
				who.settings ?? "",
			]),
		)
		.digest("hex")
		.slice(0, 24);
	const lock = join(dir, `${key}.lock`);
	const file = join(dir, `${key}.json`);
	const holderPid = takeLock(lock);
	if (holderPid !== undefined) return { busy: { pid: holderPid } };
	const prior = read(file, now);
	const id = prior?.id ?? randomUUID().slice(0, 8);
	// written whole, then renamed into place: a crash mid-write never leaves a torn record
	const write = (carried: Carried | undefined) => {
		const tmp = `${file}.${process.pid}.tmp`;
		const finishedJobs = carried ? Object.keys(carried.subagents).length + Object.keys(carried.stages).length : 0;
		const fullMeta: RunMeta | undefined = meta
			? { ...meta, updatedAt: Date.now(), finishedJobs }
			: prior?.meta
				? { ...prior.meta, updatedAt: Date.now(), finishedJobs }
				: undefined;
		writeFileSync(
			tmp,
			JSON.stringify({ id, ...(carried ? { carried } : {}), ...(fullMeta ? { meta: fullMeta } : {}) }),
			{ mode: 0o600 },
		);
		renameSync(tmp, file);
	};
	// the id is kept from the start so a run that stops mid-flight reuses its worktree on resume
	try {
		write(prior?.carried);
	} catch (e: unknown) {
		rmSync(lock, { force: true });
		throw e;
	}
	let open = true;
	return {
		id,
		key,
		carried: prior?.carried,
		keep: (c) => write(c),
		finish: () => rmSync(file, { force: true }),
		close: () => {
			if (!open) return;
			open = false;
			rmSync(lock, { force: true });
		},
	};
}

/** List stopped resumable runs (and any live locked runs) under `dir`, optionally filtered to one repository path. */
export function listPendingRuns(dir: string, repoPath?: string, now = Date.now()): PendingRunInfo[] {
	if (!existsSync(dir)) return [];
	const out: PendingRunInfo[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const key = name.slice(0, -".json".length);
		const file = join(dir, name);
		const rec = read(file, now);
		if (!rec) {
			// prune expired WIP/committed run files when not locked
			const lock = join(dir, `${key}.lock`);
			const pid = holder(lock);
			if (pid === undefined || !alive(pid)) rmSync(file, { force: true });
			continue;
		}
		if (repoPath && rec.meta?.repoPath !== repoPath) continue;
		const lock = join(dir, `${key}.lock`);
		const pid = holder(lock);
		const activePid = pid !== undefined && alive(pid) ? pid : undefined;
		const hasCarry = Boolean(rec.carried);
		if (!hasCarry && activePid === undefined) continue;
		const updatedAt = rec.meta?.updatedAt ?? mtime(file) ?? now;
		out.push({
			key,
			id: rec.id,
			...(activePid !== undefined ? { activePid } : {}),
			...(rec.meta ? { meta: rec.meta } : {}),
			hasCarry,
			updatedAt,
		});
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Whether a stopped pending run's checkpoint no longer matches the repository's current HEAD. */
export function isPendingRunStale(run: PendingRunInfo, currentHeadSha?: string): boolean {
	if (run.activePid !== undefined || !run.meta || !currentHeadSha) return false;
	if (run.meta.scope === "committed") return run.meta.headSha !== currentHeadSha;
	return run.meta.parentSha !== undefined && run.meta.parentSha !== currentHeadSha;
}

/**
 * Reconstruct exact launch parameters from a pending run's stored metadata so resuming computes the exact same
 * `RunIdentity` key (including `design`, `includeUntracked`, and `policyBaseRef` for `uncommitted-only` runs).
 */
export function resumeParamsFor(run: PendingRunInfo): ResumeParams | undefined {
	const m = run.meta;
	if (!m || run.activePid !== undefined) return undefined;
	const base = m.scope === "uncommitted-only" ? m.policyBaseRef : m.baseRef;
	return {
		repoPath: m.repoPath,
		...(base ? { base } : {}),
		...(m.scope === "committed" ? { head: m.headRef } : {}),
		scope: m.scope,
		ai: m.ai,
		design: m.design,
		force: m.force,
		includeUntracked: m.includeUntracked,
	};
}

/** Discard a stopped pending run record (refuses if a live process holds its lock). */
export function discardPendingRun(dir: string, key: string): boolean {
	const lock = join(dir, `${key}.lock`);
	const pid = holder(lock);
	if (pid !== undefined && alive(pid)) return false;
	rmSync(join(dir, `${key}.json`), { force: true });
	rmSync(lock, { force: true });
	return true;
}

/**
 * Take the lock, or say which live process holds it. The lock file appears with its pid already in it (written to a
 * temporary file, then hard-linked into place), so a reader never sees it empty. A dead holder's lock is removed only
 * under a reclaim guard (taken the same way), after reading it again there: two processes reclaiming at once can't
 * both win, and a live process's lock is never removed.
 */
function takeLock(lock: string): number | undefined {
	for (let attempt = 0; attempt < 50; attempt++) {
		if (create(lock)) return undefined;
		const pid = holder(lock);
		// released meanwhile: try again
		if (pid === undefined) continue;
		if (alive(pid)) return pid;
		// a run that died without releasing it (kill -9, a crash): take it over, one reclaimer at a time
		const guard = `${lock}.reclaim`;
		if (!create(guard)) {
			// another process is reclaiming; a guard left by one that died is old
			if (Date.now() - (mtime(guard) ?? Date.now()) > 10_000) rmSync(guard, { force: true });
			else pause(50);
			continue;
		}
		try {
			const again = holder(lock);
			if (again !== undefined && !alive(again)) rmSync(lock, { force: true });
		} finally {
			rmSync(guard, { force: true });
		}
	}
	throw new Error(`can't take the review lock ${lock}`);
}

/** Create `path` holding this process's pid, atomically; false when it exists. */
function create(path: string): boolean {
	const mine = `${path}.${process.pid}.${randomUUID().slice(0, 8)}`;
	writeFileSync(mine, String(process.pid), { mode: 0o600 });
	try {
		linkSync(mine, path);
		return true;
	} catch (e: unknown) {
		if (errorCode(e) === "EEXIST") return false;
		throw e;
	} finally {
		rmSync(mine, { force: true });
	}
}

function mtime(path: string): number | undefined {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
}

function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The pid in a lock file, or undefined when it's gone. */
function holder(lock: string): number | undefined {
	try {
		const pid = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
		// never empty (see takeLock); anything unreadable counts as a dead holder
		return Number.isInteger(pid) && pid > 0 ? pid : 0;
	} catch (e: unknown) {
		if (errorCode(e) === "ENOENT") return undefined;
		throw e;
	}
}

function alive(pid: number): boolean {
	if (pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: unknown) {
		// EPERM: it exists, under another user
		return errorCode(e) === "EPERM";
	}
}

function read(file: string, now: number): { id: string; carried?: Carried; meta?: RunMeta } | undefined {
	try {
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isRecord(raw) || typeof raw.id !== "string" || !/^[\w-]{1,32}$/.test(raw.id)) return undefined;
		const meta = parseMeta(raw.meta);
		const maxAge = meta && meta.scope !== "committed" ? MAX_WIP_AGE_MS : MAX_AGE_MS;
		if (now - statSync(file).mtimeMs > maxAge) return undefined;
		const carried = parseCarried(raw.carried);
		return { id: raw.id, ...(carried ? { carried } : {}), ...(meta ? { meta } : {}) };
	} catch {
		return undefined;
	}
}

function parseMeta(raw: unknown): RunMeta | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.repoPath !== "string" || typeof raw.headRef !== "string" || typeof raw.baseRef !== "string")
		return undefined;
	return {
		repoPath: raw.repoPath,
		headRef: raw.headRef,
		baseRef: raw.baseRef,
		headSha: typeof raw.headSha === "string" ? raw.headSha : "",
		...(typeof raw.parentSha === "string" && raw.parentSha ? { parentSha: raw.parentSha } : {}),
		...(typeof raw.policyBaseRef === "string" && raw.policyBaseRef ? { policyBaseRef: raw.policyBaseRef } : {}),
		scope:
			raw.scope === "working-tree" || raw.scope === "uncommitted-only" || raw.scope === "committed"
				? raw.scope
				: "committed",
		ai: raw.ai === true,
		design: raw.design !== false,
		includeUntracked: raw.includeUntracked !== false,
		force: raw.force === true,
		updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
		finishedJobs: typeof raw.finishedJobs === "number" ? raw.finishedJobs : 0,
	};
}

function parseCarried(raw: unknown): Carried | undefined {
	if (!isRecord(raw) || !isRecord(raw.stages) || !isRecord(raw.subagents)) return undefined;
	const stages: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw.stages)) if (typeof v === "string") stages[k] = v;
	const subagents: Record<string, JsonObject> = {};
	for (const [k, v] of Object.entries(raw.subagents)) if (isRecord(v)) subagents[k] = v as JsonObject;
	const empty = !Object.keys(stages).length && !Object.keys(subagents).length;
	return empty ? undefined : { stages, subagents };
}
