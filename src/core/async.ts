/**
 * Concurrency helpers that always wait for in-flight branches to settle before rethrowing, so a failed or
 * rate-limited phase never deletes a worktree while sibling jobs are still reading it.
 */

/** Like `Promise.all`, but waits for every branch to settle before rethrowing the first error. */
export async function settleAll<T extends readonly unknown[]>(ps: { [K in keyof T]: Promise<T[K]> }): Promise<T> {
	const list: Promise<unknown>[] = [...ps];
	const rs = await Promise.allSettled(list);
	const bad = rs.find((r): r is PromiseRejectedResult => r.status === "rejected");
	if (bad) throw bad.reason;
	return rs.map((r) => (r as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Run `fn` over `items` with at most `n` in flight. After the first error no new item starts, and every running one
 * settles before the error is rethrown.
 */
export async function pool<T>(
	items: readonly T[],
	n: number,
	fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
	const queue = items.map((item, i) => ({ item, i }));
	let failed: { error: unknown } | undefined;
	const workers = Array.from({ length: Math.min(Math.max(1, n), queue.length) }, async () => {
		for (let job = queue.shift(); job && !failed; job = queue.shift()) {
			try {
				await fn(job.item, job.i);
			} catch (error: unknown) {
				failed ??= { error };
			}
		}
	});
	await Promise.all(workers);
	if (failed) throw failed.error;
}
