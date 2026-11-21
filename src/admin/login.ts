/**
 * Interactive provider login over the admin socket.
 *
 * The server owns the credential store, so pi-ai's `models.login()` runs in the server. Its prompts and events are
 * relayed to the CLI as NDJSON frames on a dedicated connection:
 *   server → cli: {type:"event", event} | {type:"prompt", id, prompt} | {type:"cancel", id} | {type:"done", ok, error?}
 *   cli → server: {type:"start", provider} (first frame) | {type:"answer", id, value}
 */
import { chmodSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { AuthEvent, AuthPrompt, MutableModels } from "@earendil-works/pi-ai";
import { preparePrivateDir, readLines } from "./socket.ts";

type Frame = Record<string, unknown> & { type: string };

/** Parse one NDJSON line into a frame; throws (closing the connection via `readLines`) on anything else. */
function frames(socket: Socket, onFrame: (f: Frame) => void): void {
	readLines(socket, (line) => {
		const f: unknown = JSON.parse(line);
		if (typeof f !== "object" || f === null || Array.isArray(f) || typeof (f as Frame).type !== "string")
			throw new Error("invalid frame");
		onFrame(f as Frame);
	});
}
const send = (s: Socket, f: Frame) => {
	if (!s.destroyed) s.write(`${JSON.stringify(f)}\n`);
};

/** Interactive OAuth can take a while, but a login connection must not stay open forever. */
const LOGIN_DEADLINE_MS = 15 * 60_000;

export function serveLogin(
	path: string,
	models: MutableModels,
	allowed: readonly string[],
	onLogin?: (provider: string) => void,
): Server {
	preparePrivateDir(dirname(path));
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		const pending = new Map<string, (value: string) => void>();
		const abort = new AbortController();
		const deadline = setTimeout(() => socket.destroy(), LOGIN_DEADLINE_MS);
		socket.on("close", () => {
			clearTimeout(deadline);
			abort.abort(new Error("client disconnected"));
		});
		socket.on("error", () => abort.abort(new Error("client error")));
		let started = false;
		frames(socket, (f) => {
			if (f.type === "answer") {
				const id = String(f.id);
				pending.get(id)?.(String(f.value));
				pending.delete(id);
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
							const signals = [abort.signal, ...(prompt.signal ? [prompt.signal] : [])];
							const cleanup = () => {
								pending.delete(id);
								for (const s of signals) s.removeEventListener("abort", onAbort);
							};
							const onAbort = (ev: Event) => {
								cleanup();
								send(socket, { type: "cancel", id });
								reject((ev.target as AbortSignal).reason);
							};
							const already = signals.find((s) => s.aborted);
							if (already) return reject(already.reason);
							for (const s of signals) s.addEventListener("abort", onAbort, { once: true });
							pending.set(id, (value) => {
								cleanup();
								resolve(value);
							});
							const { signal: _s, ...plain } = prompt;
							send(socket, { type: "prompt", id, prompt: plain });
						}),
				})
				.then(() => {
					onLogin?.(provider);
					send(socket, { type: "done", ok: true });
				})
				.catch((e: unknown) =>
					send(socket, { type: "done", ok: false, error: e instanceof Error ? e.message : String(e) }),
				)
				.finally(() => socket.end());
		});
	});
	server.listen(path, () => chmodSync(path, 0o600));
	return server;
}

/**
 * CLI side: drive a login, asking the operator via `ask` for prompts and printing events via `print`. `ask` gets a
 * signal that aborts when the server cancels that prompt (or the connection ends).
 */
export function runLogin(
	path: string,
	provider: string,
	io: {
		ask(prompt: Record<string, unknown>, signal: AbortSignal): Promise<string>;
		print(event: Record<string, unknown>): void;
	},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		const prompts = new Map<string, AbortController>();
		let settled = false;
		const settle = (err?: Error) => {
			if (settled) return;
			settled = true;
			for (const c of prompts.values()) c.abort(err ?? new Error("login finished"));
			prompts.clear();
			err ? reject(err) : resolve();
		};
		socket.on("error", (e) => settle(new Error(`cannot reach bumblebee login socket at ${path}: ${e.message}`)));
		socket.on("close", () => settle(new Error("login connection closed before the server finished")));
		socket.on("connect", () => send(socket, { type: "start", provider }));
		frames(socket, (f) => {
			if (f.type === "event") io.print(f.event as Record<string, unknown>);
			else if (f.type === "prompt") {
				const id = String(f.id);
				const ctl = new AbortController();
				prompts.set(id, ctl);
				io.ask(f.prompt as Record<string, unknown>, ctl.signal).then(
					(value) => {
						prompts.delete(id);
						if (!ctl.signal.aborted) send(socket, { type: "answer", id, value });
					},
					(e: unknown) => {
						prompts.delete(id);
						if (ctl.signal.aborted) return; // cancelled by the server: nothing to answer
						// the operator could not answer: drop the connection so the server aborts the login
						socket.destroy();
						settle(e instanceof Error ? e : new Error(String(e)));
					},
				);
			} else if (f.type === "cancel") prompts.get(String(f.id))?.abort(new Error("prompt cancelled by server"));
			else if (f.type === "done") {
				socket.end();
				settle(f.ok === true ? undefined : new Error(String(f.error)));
			}
		});
	});
}
