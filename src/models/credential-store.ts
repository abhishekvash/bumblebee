/**
 * File-backed pi-ai CredentialStore.
 *
 * - One JSON file `{ [providerId]: Credential }`, mode 0600.
 * - Writes are atomic (write temp + fsync + rename).
 * - `modify`/`delete` are mutually exclusive per file across processes via an O_EXCL lock file, and within the process
 *   via a promise chain (pi-ai requires both). The holder refreshes the lock's mtime while it works, so only a lock
 *   whose owner died goes stale; takeover renames the stale lock aside first, so it can never remove a successor's.
 *   Release checks the token before removing. (In dev the file is pi's own auth.json, which pi locks with a
 *   `auth.json.lock` directory: both mechanisms fail on an existing path, so they exclude each other.)
 * - An existing file readable or writable by group/others, or owned by another user, is refused.
 */
import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { z } from "zod";
import { errorCode } from "../core/errors.ts";

const CredentialEntrySchema = z.looseObject({ type: z.string() });
const DataSchema = z.record(z.string(), CredentialEntrySchema);
type Data = Record<string, Credential>;

const LOCK_STALE_MS = 30_000;
const LOCK_HEARTBEAT_MS = 5_000;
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
		let handle: fs.FileHandle;
		try {
			handle = await fs.open(this.#path, "r");
		} catch (error: unknown) {
			if (errorCode(error) === "ENOENT") return {};
			throw error;
		}
		try {
			// checked on the opened file, so a swap between check and read can't slip past it
			const st = await handle.stat();
			const uid = process.getuid?.();
			if ((st.mode & 0o077) !== 0 || (uid !== undefined && st.uid !== uid))
				throw new Error(
					`refusing credential file ${this.#path}: it must be owned by this user with mode 0600 (chmod 600 it)`,
				);
			const raw: unknown = JSON.parse(await handle.readFile("utf8"));
			return DataSchema.parse(raw) as Data;
		} finally {
			await handle.close();
		}
	}

	async #save(data: Data): Promise<void> {
		await fs.mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
		const tmp = `${this.#path}.${randomUUID()}.tmp`;
		const handle = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		try {
			try {
				await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
				await handle.sync();
			} finally {
				await handle.close();
			}
			await fs.rename(tmp, this.#path);
		} catch (error: unknown) {
			// never leave a plaintext copy of the store behind
			await fs.rm(tmp, { force: true }).catch(() => undefined);
			throw error;
		}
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
			let handle: fs.FileHandle | undefined;
			try {
				handle = await fs.open(this.#lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
			} catch (error: unknown) {
				if (errorCode(error) !== "EEXIST") throw error;
				const stat = await fs.stat(this.#lockPath).catch(() => undefined);
				if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) await this.#breakStale(stat.ino);
				else await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
				continue;
			}
			try {
				await handle.writeFile(token);
			} catch (error: unknown) {
				// a lock we created but couldn't claim would stall every writer until it went stale
				await handle.close().catch(() => undefined);
				await fs.rm(this.#lockPath, { force: true }).catch(() => undefined);
				throw error;
			}
			await handle.close();
			// keep the lock fresh while the (possibly slow) credential callback runs
			const heartbeat = setInterval(() => {
				const now = new Date();
				void fs.utimes(this.#lockPath, now, now).catch(() => undefined);
			}, LOCK_HEARTBEAT_MS);
			heartbeat.unref();
			return async () => {
				clearInterval(heartbeat);
				// only remove our own lock: check the token first, then remove. Never move the lock away before knowing
				// it's ours, which left a window with no lock at all. While we held it the heartbeat kept it fresh, so
				// nobody could have taken it over as stale.
				const owner = await fs.readFile(this.#lockPath, "utf8").catch(() => "");
				if (owner === token) await fs.rm(this.#lockPath, { force: true });
			};
		}
	}

	/**
	 * Remove a stale lock without racing a contender: rename it to a unique name (atomic, only one contender wins),
	 * then confirm it is still the same stale file. A fresh lock moved by mistake is put back.
	 */
	async #breakStale(ino: number): Promise<void> {
		const aside = `${this.#lockPath}.${randomUUID()}.stale`;
		if (
			!(await fs.rename(this.#lockPath, aside).then(
				() => true,
				() => false,
			))
		)
			return;
		const st = await fs.stat(aside).catch(() => undefined);
		if (st && (st.ino !== ino || Date.now() - st.mtimeMs <= LOCK_STALE_MS))
			await fs.link(aside, this.#lockPath).catch(() => undefined);
		await fs.rm(aside, { force: true });
	}
}
