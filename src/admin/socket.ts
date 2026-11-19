/**
 * Unix admin socket: newline-delimited JSON requests/responses. The CLI talks to the running server here, so no
 * second process ever opens the SQLite storage (pi-durable has no cross-process locking).
 *
 * Socket file mode is 0600, and the directory is 0700: only the container user can connect.
 */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname } from "node:path";

export type AdminRequest = { readonly id: string; readonly method: string; readonly params?: unknown };
export type AdminResponse =
	| { readonly id: string; readonly ok: true; readonly result: unknown }
	| { readonly id: string; readonly ok: false; readonly error: string };
export type AdminHandlers = Record<string, (params: unknown) => Promise<unknown>>;

export function serveAdmin(path: string, handlers: AdminHandlers): Server {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			buffer += chunk;
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				void handle(line).then((res) => socket.write(`${JSON.stringify(res)}\n`));
				nl = buffer.indexOf("\n");
			}
		});
		socket.on("error", () => socket.destroy());
	});

	async function handle(line: string): Promise<AdminResponse> {
		let req: AdminRequest;
		try {
			req = JSON.parse(line) as AdminRequest;
		} catch {
			return { id: "?", ok: false, error: "invalid JSON" };
		}
		const fn = handlers[req.method];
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
		let buffer = "";
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`admin call ${method} timed out`));
		}, timeoutMs);
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, method, params })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk;
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			clearTimeout(timer);
			socket.end();
			const res = JSON.parse(buffer.slice(0, nl)) as AdminResponse;
			if (res.ok) resolve(res.result);
			else reject(new Error(res.error));
		});
		socket.on("error", (e) => {
			clearTimeout(timer);
			reject(new Error(`cannot reach bumblebee admin socket at ${path}: ${e.message}`));
		});
	});
}
