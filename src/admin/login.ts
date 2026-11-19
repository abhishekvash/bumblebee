/**
 * Interactive provider login over the admin socket.
 *
 * The server owns the credential store, so pi-ai's `models.login()` runs in the server. Its prompts and events are
 * relayed to the CLI as NDJSON frames on a dedicated connection:
 *   server → cli: {type:"event", event} | {type:"prompt", id, prompt} | {type:"done", ok, error?}
 *   cli → server: {type:"start", provider} (first frame) | {type:"answer", id, value}
 */
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { AuthEvent, AuthPrompt, MutableModels } from "@earendil-works/pi-ai";

type Frame = Record<string, unknown> & { type: string };

function frames(socket: Socket, onFrame: (f: Frame) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl >= 0) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			if (line.trim()) onFrame(JSON.parse(line) as Frame);
			nl = buffer.indexOf("\n");
		}
	});
}
const send = (s: Socket, f: Frame) => s.write(`${JSON.stringify(f)}\n`);

export function serveLogin(path: string, models: MutableModels, allowed: readonly string[]): Server {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		const pending = new Map<string, (value: string) => void>();
		const abort = new AbortController();
		socket.on("close", () => abort.abort(new Error("client disconnected")));
		socket.on("error", () => abort.abort(new Error("client error")));
		let started = false;
		frames(socket, (f) => {
			if (f.type === "answer") {
				pending.get(String(f.id))?.(String(f.value));
				pending.delete(String(f.id));
				return;
			}
			if (f.type !== "start" || started) return;
			started = true;
			const provider = String(f.provider);
			if (!allowed.includes(provider)) {
				send(socket, { type: "done", ok: false, error: `login not supported for ${provider}` });
				socket.end();
				return;
			}
			let seq = 0;
			models
				.login(provider, "oauth", {
					signal: abort.signal,
					notify: (event: AuthEvent) => send(socket, { type: "event", event }),
					prompt: (prompt: AuthPrompt) =>
						new Promise<string>((resolve, reject) => {
							const id = String(++seq);
							pending.set(id, resolve);
							abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true });
							const { signal: _s, ...plain } = prompt;
							send(socket, { type: "prompt", id, prompt: plain });
						}),
				})
				.then(() => send(socket, { type: "done", ok: true }))
				.catch((e: unknown) =>
					send(socket, { type: "done", ok: false, error: e instanceof Error ? e.message : String(e) }),
				)
				.finally(() => socket.end());
		});
	});
	server.listen(path, () => chmodSync(path, 0o600));
	return server;
}

/** CLI side: drive a login, asking the operator via `ask` for prompts and printing events via `print`. */
export function runLogin(
	path: string,
	provider: string,
	io: { ask(prompt: Record<string, unknown>): Promise<string>; print(event: Record<string, unknown>): void },
): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		socket.on("error", (e) => reject(new Error(`cannot reach bumblebee login socket at ${path}: ${e.message}`)));
		socket.on("connect", () => send(socket, { type: "start", provider }));
		frames(socket, (f) => {
			if (f.type === "event") io.print(f.event as Record<string, unknown>);
			else if (f.type === "prompt")
				void io
					.ask(f.prompt as Record<string, unknown>)
					.then((value) => send(socket, { type: "answer", id: f.id, value }));
			else if (f.type === "done") f.ok ? resolve() : reject(new Error(String(f.error)));
		});
	});
}
