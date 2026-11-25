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
import { z } from "zod";
import { ADMIN_DEFAULTS, type ProviderId } from "../config/constants.ts";
import { errorMessage, isAbortError, serializeError } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { log } from "../log.ts";
import { preparePrivateDir, readLines } from "./socket.ts";

export type LoginEvent =
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; verificationUri: string; userCode: string }
	| { type: "message"; text: string };

const LoginEventSchema: z.ZodType<LoginEvent> = z.record(z.string(), z.unknown()).transform((raw): LoginEvent => {
	if (raw.type === "auth_url" && typeof raw.url === "string") {
		return {
			type: "auth_url",
			url: raw.url,
			...(typeof raw.instructions === "string" ? { instructions: raw.instructions } : {}),
		};
	}
	if (raw.type === "device_code" && typeof raw.verificationUri === "string" && typeof raw.userCode === "string") {
		return { type: "device_code", verificationUri: raw.verificationUri, userCode: raw.userCode };
	}
	return { type: "message", text: typeof raw.message === "string" ? raw.message : JSON.stringify(raw) };
});

export type LoginPrompt =
	| { type: "select"; message: string; options: { id: string; label: string }[] }
	| { type: "text"; message: string };

const SelectOptionSchema = z.object({ id: z.string(), label: z.string() });
const LoginPromptSchema: z.ZodType<LoginPrompt> = z
	.object({ type: z.string(), message: z.string(), options: z.unknown().optional() })
	.transform((raw): LoginPrompt => {
		if (raw.type === "select") {
			const opts = z.array(SelectOptionSchema).safeParse(raw.options);
			if (opts.success && opts.data.length > 0) {
				return { type: "select", message: raw.message, options: opts.data };
			}
		}
		return { type: "text", message: raw.message };
	});

const ClientFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("start"), provider: z.string() }),
	z.object({ type: z.literal("answer"), id: z.string(), value: z.string() }),
]);

const ServerFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("event"), event: LoginEventSchema }),
	z.object({ type: z.literal("prompt"), id: z.string(), prompt: LoginPromptSchema }),
	z.object({ type: z.literal("cancel"), id: z.string() }),
	z.object({ type: z.literal("done"), ok: z.boolean(), error: z.string().optional() }),
]);

export function parseServerFrame(raw: unknown) {
	return ServerFrameSchema.safeParse(raw);
}

export function parseClientFrame(raw: unknown) {
	return ClientFrameSchema.safeParse(raw);
}

function readFrames<T>(
	socket: Socket,
	schema: z.ZodType<T>,
	onFrame: (f: T) => void,
	onError?: (err: Error) => void,
): void {
	readLines(socket, (line) => {
		let raw: unknown;
		try {
			raw = JSON.parse(line);
		} catch (e: unknown) {
			const err = new Error(`invalid login frame JSON: ${errorMessage(e)}`);
			onError?.(err);
			throw err;
		}
		const parsed = schema.safeParse(raw);
		if (!parsed.success) {
			const err = new Error(`invalid login frame: ${parsed.error.message}`);
			onError?.(err);
			throw err;
		}
		onFrame(parsed.data);
	});
}

const send = (s: Socket, f: unknown) => {
	if (!s.destroyed) s.write(`${JSON.stringify(f)}\n`);
};

export function serveLogin(
	path: string,
	models: MutableModels,
	allowed: readonly ProviderId[],
	onLogin?: (provider: ProviderId) => void,
): Server {
	preparePrivateDir(dirname(path));
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		const pending = new Map<string, (value: string) => void>();
		const abort = new AbortController();
		const deadline = setTimeout(() => socket.destroy(), ADMIN_DEFAULTS.loginDeadlineMs);
		socket.on("close", () => {
			clearTimeout(deadline);
			abort.abort(new Error("client disconnected"));
		});
		socket.on("error", () => abort.abort(new Error("client error")));
		let started = false;
		readFrames(socket, ClientFrameSchema, (f) => {
			if (f.type === "answer") {
				pending.get(f.id)?.(f.value);
				pending.delete(f.id);
				return;
			}
			if (started) return;
			started = true;
			const provider = allowed.find((p) => p === f.provider);
			if (!provider) {
				send(socket, { type: "done", ok: false, error: `login not supported for ${f.provider}` });
				socket.end();
				return;
			}
			let seq = 0;
			void models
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
								const reason: unknown = (ev.target as AbortSignal | null)?.reason;
								reject(reason instanceof Error ? reason : new Error(errorMessage(reason ?? "aborted")));
							};
							const already = signals.find((s) => s.aborted);
							if (already) {
								reject(
									already.reason instanceof Error ? already.reason : new Error(String(already.reason ?? "aborted")),
								);
								return;
							}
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
				.catch((e: unknown) => {
					if (!abort.signal.aborted && !isAbortError(e)) {
						log.warn({ provider, err: serializeError(e) }, "provider login failed");
					}
					send(socket, { type: "done", ok: false, error: redactSecrets(errorMessage(e)) });
				})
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
		ask(prompt: LoginPrompt, signal: AbortSignal): Promise<string>;
		print(event: LoginEvent): void;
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
			if (err) reject(err);
			else resolve();
		};
		socket.on("error", (e) => settle(new Error(`cannot reach bumblebee login socket at ${path}: ${e.message}`)));
		socket.on("close", () => settle(new Error("login connection closed before the server finished")));
		socket.on("connect", () => send(socket, { type: "start", provider }));
		readFrames(
			socket,
			ServerFrameSchema,
			(f) => {
				switch (f.type) {
					case "event":
						io.print(f.event);
						break;
					case "prompt": {
						const ctl = new AbortController();
						prompts.set(f.id, ctl);
						void io.ask(f.prompt, ctl.signal).then(
							(value) => {
								prompts.delete(f.id);
								if (!ctl.signal.aborted) send(socket, { type: "answer", id: f.id, value });
							},
							(e: unknown) => {
								prompts.delete(f.id);
								if (ctl.signal.aborted) return; // cancelled by the server: nothing to answer
								// the operator could not answer: drop the connection so the server aborts the login
								socket.destroy();
								settle(e instanceof Error ? e : new Error(errorMessage(e)));
							},
						);
						break;
					}
					case "cancel":
						prompts.get(f.id)?.abort(new Error("prompt cancelled by server"));
						break;
					case "done":
						socket.end();
						settle(f.ok ? undefined : new Error(f.error ?? "login failed"));
						break;
				}
			},
			(err) => settle(err),
		);
	});
}

/**
 * The same login without a server (the local CLI): `models.login()` runs in this process against its own credential
 * store, with prompts and events mapped exactly as the socket relays them.
 */
export async function loginDirect(
	models: MutableModels,
	provider: ProviderId,
	io: {
		ask(prompt: LoginPrompt, signal: AbortSignal): Promise<string>;
		print(event: LoginEvent): void;
	},
): Promise<void> {
	const abort = new AbortController();
	await models.login(provider, "oauth", {
		signal: abort.signal,
		notify: (event: AuthEvent) => io.print(LoginEventSchema.parse(event)),
		prompt: (prompt: AuthPrompt) => io.ask(LoginPromptSchema.parse(prompt), prompt.signal ?? abort.signal),
	});
}
