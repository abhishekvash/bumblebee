/**
 * Per-key in-process FIFO serialization queue. Tasks sharing a key run one at a time in submission order;
 * errors propagate to the caller without poisoning subsequent tasks for the same key.
 */
export class KeyedQueue {
	readonly #tails = new Map<string, Promise<void>>();

	run<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.#tails.get(key) ?? Promise.resolve();
		const next = prev.then(fn);
		const tail = next.then(
			() => undefined,
			() => undefined,
		);
		this.#tails.set(key, tail);
		void tail.then(() => {
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		});
		return next;
	}
}
