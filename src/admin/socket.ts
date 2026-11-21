/**
 * Unix admin socket: newline-delimited JSON requests/responses. The CLI talks to the running server here, so no
 * second process ever opens the SQLite storage (pi-durable has no cross-process locking; `acquireInstanceLock`
 * keeps a second server off the same data directory).
 *
 * Socket file mode is 0600, and the directory is 0700 and owned by us (checked before binding): only the container
 * user can connect.
 */
import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type AdminRequest = { readonly id: string; readonly method: string; readonly params?: unknown };
export type AdminResponse =
	| { readonly id: string; readonly ok: true; readonly result: unknown }
	| { readonly id: string; readonly ok: false; readonly error: string };
export type AdminHandlers = Record<string, (params: unknown) => Promise<unknown>>;

/** Largest NDJSON line either side accepts; anything bigger is a protocol error and closes the connection. */
export const MAX_FRAME_BYTES = 1 << 20;
const MAX_IN_FLIGHT = 4;
const IDLE_MS = 5 * 60_000;

/**
 * Create the socket directory 0700 and refuse to bind if an existing one is not a directory owned by this user, or
 * is accessible to group/others (mkdir's mode does not apply to an existing directory).
 */
export function preparePrivateDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
	if (typeof process.getuid === "function" && st.uid !== process.getuid())
		throw new Error(`${dir} is not owned by the service user`);
	if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Exclusive per-data-dir lock, held for the life of the process. It's an OS lock on a small SQLite file (exclusive
 * locking mode, one open transaction): the kernel releases it when the process dies, however it dies, so there's no
 * stale-PID guessing, no create-then-write race, and processes in different PID namespaces (two containers on one
 * volume) still exclude each other. Call before opening storage or unlinking socket paths.
 */
const held: DatabaseSync[] = [];
export function acquireInstanceLock(path: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(path, { timeout: 0 });
	try {
		db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
	} catch (e) {
		db.close();
		if (/locked|busy/i.test((e as Error).message))
			throw new Error(`another bumblebee server is using this data directory (lock ${path})`);
		throw e;
	}
	chmodSync(path, 0o600);
	held.push(db); // keep a reference: the lock lasts as long as the handle
}

/**
 * Split a socket's input into NDJSON lines with a size cap. A line that is too long, or a callback that throws,
 * destroys only this connection.
 */
export function readLines(socket: Socket, onLine: (line: string) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			// the cap applies to complete lines too, in bytes
			if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
				socket.destroy();
				return;
			}
			try {
				if (line.trim()) onLine(line);
			} catch {
				socket.destroy();
				return;
			}
			nl = buffer.indexOf("\n");
		}
		if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) socket.destroy();
	});
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function serveAdmin(path: string, handlers: AdminHandlers): Server {
	preparePrivateDir(dirname(path));
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		let inFlight = 0;
		// idle = nothing in flight: a long admin request (refresh-osv, ~30 min) keeps its connection
		socket.setTimeout(IDLE_MS, () => {
			if (inFlight === 0) socket.destroy();
		});
		socket.on("error", () => socket.destroy());
		readLines(socket, (line) => {
			if (inFlight >= MAX_IN_FLIGHT) {
				socket.write(`${JSON.stringify({ id: "?", ok: false, error: "too many requests in flight" })}\n`);
				return;
			}
			inFlight++;
			void handle(line)
				.catch((e: unknown): AdminResponse => ({ id: "?", ok: false, error: String(e) }))
				.then((res) => {
					inFlight--;
					if (!socket.destroyed) socket.write(`${JSON.stringify(res)}\n`);
				});
		});
	});

	async function handle(line: string): Promise<AdminResponse> {
		let raw: unknown;
		try {
			raw = JSON.parse(line);
		} catch {
			return { id: "?", ok: false, error: "invalid JSON" };
		}
		if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.method !== "string")
			return { id: "?", ok: false, error: "invalid request" };
		const req = raw as AdminRequest;
		const fn = Object.hasOwn(handlers, req.method) ? handlers[req.method] : undefined;
		if (!fn) return { id: req.id, ok: false, error: `unknown method ${req.method}` };
		try {
			return { id: req.id, ok: true, result: await fn(req.params) };
		} catch (error) {
			return { id: req.id, ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	}

	server.listen(path, () => chmodSync(path, 0o600));
	return server;
}

/** One request/response round trip. */
export function callAdmin(path: string, method: string, params?: unknown, timeoutMs = 120_000): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		const id = Math.random().toString(36).slice(2);
		let settled = false;
		const settle = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			socket.destroy();
			settle(() => reject(new Error(`admin call ${method} timed out`)));
		}, timeoutMs);
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
		readLines(socket, (line) => {
			socket.end();
			let res: unknown;
			try {
				res = JSON.parse(line);
			} catch {
				settle(() => reject(new Error(`admin call ${method}: invalid response`)));
				return;
			}
			if (!isRecord(res) || res.id !== id || typeof res.ok !== "boolean") {
				settle(() => reject(new Error(`admin call ${method}: invalid response`)));
				return;
			}
			const r = res as AdminResponse;
			settle(() => (r.ok ? resolve(r.result) : reject(new Error(String(r.error)))));
		});
		socket.on("error", (e) =>
			settle(() => reject(new Error(`cannot reach bumblebee admin socket at ${path}: ${e.message}`))),
		);
		socket.on("close", () => settle(() => reject(new Error(`admin call ${method}: server closed the connection`))));
	});
}
