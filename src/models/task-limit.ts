/**
 * Per-task model concurrency for forced reviews (size policy): a review forced past the size ceiling runs at
 * most `n` concurrent job(s) per quota pool (`claude`, `antigravity`, ...), so other reviews and replies keep slots.
 * Reviews within the ceiling register nothing and are unaffected.
 */
import type { TaskId } from "@earendil-works/pi-durable";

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

const limits = new Map<TaskId, { max: number; pools: Map<string, Semaphore> }>();

/** Limit task `taskId` to `n` concurrent jobs per quota pool. */
export function limitTask(taskId: TaskId, n = 1): void {
	if (!limits.has(taskId)) limits.set(taskId, { max: n, pools: new Map() });
}

export function unlimitTask(taskId: TaskId): void {
	limits.delete(taskId);
}

export function isLimited(taskId: TaskId): boolean {
	return limits.has(taskId);
}

/** Run `fn` under the task's per-pool limit, if the task has one. */
export function withTaskLimit<T>(taskId: TaskId | undefined, pool: string, fn: () => Promise<T>): Promise<T> {
	const entry = taskId === undefined ? undefined : limits.get(taskId);
	if (!entry) return fn();
	let sem = entry.pools.get(pool);
	if (!sem) {
		sem = new Semaphore(entry.max);
		entry.pools.set(pool, sem);
	}
	return sem.run(fn);
}
