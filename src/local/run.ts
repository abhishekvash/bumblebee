/**
 * One local review across runs: the same repository, commits and options. A run that stops (a model's limit, a
 * failure, Ctrl-C) keeps what it finished and its run id; the next run of the same review gets both back. The id names
 * the review's worktree, so OCR finds its unfinished session at the same path and resumes it. A review that finishes
 * drops the record: running it again starts fresh, with a new id and a fresh OCR pass.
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
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-durable";
import { errorCode, isRecord } from "../core/errors.ts";
import type { Carried } from "../durable/carry.ts";

export type RunIdentity = {
	path: string;
	head: string;
	base: string;
	ai: boolean;
	force: boolean;
	/** Whatever else decides the output (models, modes), serialized: another setting is another review. */
	settings?: string;
};

export type LocalRun = {
	readonly id: string;
	readonly carried: Carried | undefined;
	keep(c: Carried): void;
	finish(): void;
	close(): void;
};

/** A stopped review is picked up for a week; after that it starts over. */
const MAX_AGE_MS = 7 * 24 * 3600_000;

export function openRun(dir: string, who: RunIdentity, now = Date.now()): LocalRun | { busy: { pid: number } } {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const key = createHash("sha256")
		.update(JSON.stringify([who.path, who.head, who.base, who.ai, who.force, who.settings ?? ""]))
		.digest("hex")
		.slice(0, 24);
	const lock = join(dir, `${key}.lock`);
	const file = join(dir, `${key}.json`);
	const holder = takeLock(lock);
	if (holder !== undefined) return { busy: { pid: holder } };
	const prior = read(file, now);
	const id = prior?.id ?? randomUUID().slice(0, 8);
	// written whole, then renamed into place: a crash mid-write never leaves a torn record
	const write = (carried: Carried | undefined) => {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ id, ...(carried ? { carried } : {}) }), { mode: 0o600 });
		renameSync(tmp, file);
	};
	// the id is kept from the start: a run that stops before finishing anything still has an OCR session to resume
	try {
		write(prior?.carried);
	} catch (e: unknown) {
		rmSync(lock, { force: true });
		throw e;
	}
	let open = true;
	return {
		id,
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

function read(file: string, now: number): { id: string; carried?: Carried } | undefined {
	try {
		if (now - statSync(file).mtimeMs > MAX_AGE_MS) return undefined;
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isRecord(raw) || typeof raw.id !== "string" || !/^[\w-]{1,32}$/.test(raw.id)) return undefined;
		const carried = parseCarried(raw.carried);
		return { id: raw.id, ...(carried ? { carried } : {}) };
	} catch {
		return undefined;
	}
}

function parseCarried(raw: unknown): Carried | undefined {
	if (!isRecord(raw) || !isRecord(raw.stages) || !isRecord(raw.subagents)) return undefined;
	const stages: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw.stages)) if (typeof v === "string") stages[k] = v;
	const subagents: Record<string, JsonObject> = {};
	for (const [k, v] of Object.entries(raw.subagents)) if (isRecord(v)) subagents[k] = v as JsonObject;
	const empty = !Object.keys(stages).length && !Object.keys(subagents).length && !isRecord(raw.ocr);
	return empty ? undefined : { stages, subagents, ocr: isRecord(raw.ocr) ? (raw.ocr as JsonObject) : null };
}
