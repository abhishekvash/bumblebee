/**
 * Per-task model concurrency for forced reviews (round 4 size policy): a review forced past the size ceiling runs at
 * most one Opus conversation at a time (and one Sol conversation), so the other admission slots stay free for other
 * PRs and replies. Reviews within the ceiling register nothing and are unaffected. In memory only: a restarted phase
 * registers its limit again before it starts any model work.
 */
import type { Role } from "./index.ts";

const OPUS_TIERS = new Set<Role>(["hunt", "verify", "consolidate", "main", "reply"]);
const familyOf = (tier: Role) => (OPUS_TIERS.has(tier) ? "opus" : "sol");

class Semaphore {
	#free: number;
	readonly #waiters: (() => void)[] = [];
	constructor(n: number) {
		this.#free = n;
	}
	async run<T>(fn: () => Promise<T>): Promise<T> {
		while (this.#free <= 0) await new Promise<void>((r) => this.#waiters.push(r));
		this.#free--;
		try {
			return await fn();
		} finally {
			this.#free++;
			this.#waiters.shift()?.();
		}
	}
}

const limits = new Map<number, Map<string, Semaphore>>();

/** Limit task `taskId` to `n` concurrent conversations per model family (Opus, Sol). */
export function limitTask(taskId: number, n = 1): void {
	if (!limits.has(taskId))
		limits.set(
			taskId,
			new Map([
				["opus", new Semaphore(n)],
				["sol", new Semaphore(n)],
			]),
		);
}

export function unlimitTask(taskId: number): void {
	limits.delete(taskId);
}

export function isLimited(taskId: number): boolean {
	return limits.has(taskId);
}

/** Run `fn` (which takes an admission slot) under the task's limit for `tier`, if the task has one. */
export function withTaskLimit<T>(taskId: number | undefined, tier: Role, fn: () => Promise<T>): Promise<T> {
	const sem = taskId === undefined ? undefined : limits.get(taskId)?.get(familyOf(tier));
	return sem ? sem.run(fn) : fn();
}
