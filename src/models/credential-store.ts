/**
 * File-backed pi-ai CredentialStore.
 *
 * - One JSON file `{ [providerId]: Credential }`, mode 0600.
 * - Writes are atomic (write temp + fsync + rename).
 * - `modify`/`delete` are mutually exclusive per file across processes via an O_EXCL lock file with stale-lock
 *   takeover, and per provider within the process via a promise chain (pi-ai requires both).
 */
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

type Data = Record<string, Credential>;

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 25;

export class FileCredentialStore implements CredentialStore {
	readonly #path: string;
	readonly #lockPath: string;
	#chain: Promise<unknown> = Promise.resolve();

	constructor(path: string) {
		this.#path = path;
		this.#lockPath = `${path}.lock`;
	}

	async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
		return (await this.#load())[providerId];
	}

	async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		const data = await this.#load();
		return Object.entries(data).map(([providerId, c]) => ({ providerId, type: c.type }));
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#exclusive(options?.signal, async () => {
			const data = await this.#load();
			const next = await fn(data[providerId]);
			if (next === undefined) return data[providerId];
			data[providerId] = next;
			await this.#save(data);
			return next;
		});
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.#exclusive(options?.signal, async () => {
			const data = await this.#load();
			if (!(providerId in data)) return;
			delete data[providerId];
			await this.#save(data);
		});
	}

	async #load(): Promise<Data> {
		try {
			return JSON.parse(await fs.readFile(this.#path, "utf8")) as Data;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
	}

	async #save(data: Data): Promise<void> {
		await fs.mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
		const tmp = `${this.#path}.${randomUUID()}.tmp`;
		const handle = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		try {
			await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(tmp, this.#path);
	}

	/** In-process serialization, then the cross-process file lock. */
	#exclusive<T>(signal: AbortSignal | undefined, body: () => Promise<T>): Promise<T> {
		const run = this.#chain.then(async () => {
			const release = await this.#lock(signal);
			try {
				return await body();
			} finally {
				await release();
			}
		});
		this.#chain = run.catch(() => undefined);
		return run;
	}

	async #lock(signal: AbortSignal | undefined): Promise<() => Promise<void>> {
		await fs.mkdir(dirname(this.#lockPath), { recursive: true, mode: 0o700 });
		const token = `${process.pid}:${randomUUID()}`;
		for (;;) {
			signal?.throwIfAborted();
			try {
				const handle = await fs.open(this.#lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
				await handle.writeFile(token);
				await handle.close();
				return async () => {
					// only remove our own lock
					const owner = await fs.readFile(this.#lockPath, "utf8").catch(() => "");
					if (owner === token) await fs.rm(this.#lockPath, { force: true });
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const stat = await fs.stat(this.#lockPath).catch(() => undefined);
				if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
					await fs.rm(this.#lockPath, { force: true });
					continue;
				}
				await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
			}
		}
	}
}
