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
import { z } from "zod";
import { ADMIN_DEFAULTS, PROVIDER_IDS, type ProviderId } from "../config/constants.ts";
import { errorMessage, isExpectedError, serializeError } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { log } from "../log.ts";
import { captureError } from "../sentry.ts";

const AdminStatusSchema = z.object({
	paused: z.boolean(),
	scheduling: z.string(),
	liveTasks: z.record(z.string(), z.number()),
	providers: z.array(z.object({ id: z.enum(PROVIDER_IDS), configured: z.boolean() })),
	harnesses: z
		.array(
			z.object({
				kind: z.string(),
				pool: z.string(),
				concurrency: z.number(),
				ready: z.boolean(),
				detail: z.string().optional(),
			}),
		)
		.optional(),
	roles: z
		.record(
			z.string(),
			z.object({
				harness: z.string(),
				model: z.string().optional(),
				effort: z.string(),
				stage1: z.boolean().optional(),
			}),
		)
		.optional(),
	admission: z.record(
		z.string(),
		z.object({
			inFlight: z.number(),
			coolingUntil: z.string().nullable(),
			reason: z.string().nullable(),
		}),
	),
	osvDb: z.object({ ready: z.boolean(), ageHours: z.number().nullable(), stale: z.boolean() }).optional(),
	keys: z.object({ gemini: z.boolean() }).optional(),
	atlas: z.object({ enabled: z.boolean(), mcpEnabled: z.boolean(), features: z.number() }).optional(),
	sentry: z.object({ enabled: z.boolean(), environment: z.string(), release: z.string().nullable() }).optional(),
});

export type AdminStatus = {
	readonly paused: boolean;
	readonly scheduling: string;
	readonly liveTasks: Record<string, number>;
	readonly providers: { readonly id: ProviderId; readonly configured: boolean }[];
	readonly harnesses?:
		| {
				readonly kind: string;
				readonly pool: string;
				readonly concurrency: number;
				readonly ready: boolean;
				readonly detail?: string | undefined;
		  }[]
		| undefined;
	readonly roles?:
		| Record<
				string,
				{
					readonly harness: string;
					readonly model?: string | undefined;
					readonly effort: string;
					readonly stage1?: boolean | undefined;
				}
		  >
		| undefined;
	readonly admission: Record<string, { inFlight: number; coolingUntil: string | null; reason: string | null }>;
	readonly osvDb?: { readonly ready: boolean; readonly ageHours: number | null; readonly stale: boolean } | undefined;
	readonly keys?: { readonly gemini: boolean } | undefined;
	readonly atlas?: { readonly enabled: boolean; readonly mcpEnabled: boolean; readonly features: number } | undefined;
	readonly sentry?:
		| { readonly enabled: boolean; readonly environment: string; readonly release: string | null }
		| undefined;
};

export type AdminProtocol = {
	status: { params: undefined; result: AdminStatus };
	"refresh-osv": { params: undefined; result: { ok: boolean; detail: string } };
	reconcile: { params: undefined; result: { synced: number; failed: string[] } };
};

export type AdminMethod = keyof AdminProtocol;
export type AdminHandlers = {
	[M in AdminMethod]: (params: AdminProtocol[M]["params"]) => Promise<AdminProtocol[M]["result"]>;
};

const AdminResultSchemas: { [M in AdminMethod]: z.ZodType<AdminProtocol[M]["result"]> } = {
	status: AdminStatusSchema,
	"refresh-osv": z.object({ ok: z.boolean(), detail: z.string() }),
	reconcile: z.object({ synced: z.number(), failed: z.array(z.string()) }),
};

const AdminRequestSchema = z.object({
	id: z.string(),
	method: z.string(),
	params: z.unknown().optional(),
});

const AdminResponseSchema = z.discriminatedUnion("ok", [
	z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
	z.object({ id: z.string(), ok: z.literal(false), error: z.string() }),
]);

export type AdminResponse = z.infer<typeof AdminResponseSchema>;

/** Largest NDJSON line either side accepts; anything bigger is a protocol error and closes the connection. */
export const MAX_FRAME_BYTES = ADMIN_DEFAULTS.maxFrameBytes;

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
	} catch (e: unknown) {
		db.close();
		if (/locked|busy/i.test(errorMessage(e)))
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

function isAdminMethod(handlers: AdminHandlers, method: string): method is AdminMethod {
	return Object.hasOwn(handlers, method);
}

export function serveAdmin(path: string, handlers: AdminHandlers): Server {
	preparePrivateDir(dirname(path));
	rmSync(path, { force: true });
	const server = createServer((socket) => {
		let inFlight = 0;
		// idle = nothing in flight: a long admin request (refresh-osv, ~30 min) keeps its connection
		socket.setTimeout(ADMIN_DEFAULTS.idleMs, () => {
			if (inFlight === 0) socket.destroy();
		});
		socket.on("error", () => socket.destroy());
		readLines(socket, (line) => {
			if (inFlight >= ADMIN_DEFAULTS.maxInFlight) {
				socket.write(`${JSON.stringify({ id: "?", ok: false, error: "too many requests in flight" })}\n`);
				return;
			}
			inFlight++;
			void handle(line)
				.catch((e: unknown): AdminResponse => ({ id: "?", ok: false, error: errorMessage(e) }))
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
		const parsed = AdminRequestSchema.safeParse(raw);
		if (!parsed.success) return { id: "?", ok: false, error: "invalid request" };
		const req = parsed.data;
		if (!isAdminMethod(handlers, req.method)) return { id: req.id, ok: false, error: `unknown method ${req.method}` };
		try {
			return { id: req.id, ok: true, result: await handlers[req.method](undefined) };
		} catch (error: unknown) {
			if (!isExpectedError(error)) {
				log.error({ method: req.method, err: serializeError(error) }, "admin handler failed");
				captureError(error, { component: "admin.socket", tags: { method: req.method } });
			}
			return { id: req.id, ok: false, error: redactSecrets(errorMessage(error)) };
		}
	}

	server.listen(path, () => chmodSync(path, 0o600));
	return server;
}

/** One typed request/response round trip over the admin socket. */
export function callAdmin<M extends AdminMethod>(
	path: string,
	method: M,
	params?: AdminProtocol[M]["params"],
	timeoutMs: number = ADMIN_DEFAULTS.callTimeoutMs,
): Promise<AdminProtocol[M]["result"]> {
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
			let raw: unknown;
			try {
				raw = JSON.parse(line);
			} catch {
				settle(() => reject(new Error(`admin call ${method}: invalid response`)));
				return;
			}
			const parsed = AdminResponseSchema.safeParse(raw);
			if (!parsed.success || parsed.data.id !== id) {
				settle(() => reject(new Error(`admin call ${method}: invalid response`)));
				return;
			}
			const r = parsed.data;
			if (!r.ok) {
				settle(() => reject(new Error(r.error)));
				return;
			}
			const resultParsed = AdminResultSchemas[method].safeParse(r.result);
			if (!resultParsed.success) {
				settle(() => reject(new Error(`admin call ${method}: invalid result payload`)));
				return;
			}
			settle(() => resolve(resultParsed.data));
		});
		socket.on("error", (e) =>
			settle(() => reject(new Error(`cannot reach bumblebee admin socket at ${path}: ${e.message}`))),
		);
		socket.on("close", () => settle(() => reject(new Error(`admin call ${method}: server closed the connection`))));
	});
}
