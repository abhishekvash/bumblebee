/**
 * Unified `HarnessRunner`: single execution seam for every Bumblebee AI stage, Atlas, and Replies.
 *
 * Owns:
 *   - Role resolution from `harnesses.yml` (folding `{ harness, model, effort }` into memo & carry keys so editing
 *     `harnesses.yml` never replays stale results from a previous backend);
 *   - Durable memoization (`runtime.memo`) + cross-retry carry-over (`carriedSubagent` / `remember`), ignoring
 *     corrupt or legacy carried entries cleanly;
 *   - Quota-pool admission (`Admission`), per-task forced-review caps (`withTaskLimit`), short in-process cooldown
 *     waits vs. durable `RetryLater`, one transient retry, and live `progressJob` reporting.
 */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-durable";
import { z } from "zod";
import { ReadSpanSchema } from "../agents/tools.ts";
import { errorMessage } from "../core/errors.ts";
import { carriedSubagent, remember } from "../durable/carry.ts";
import type { AnyRuntime } from "../durable/util.ts";
import {
	type Admission,
	type FailureKind,
	IN_PROCESS_WAIT_MS,
	ProviderCooling,
	RetryLater,
} from "../models/admission.ts";
import { withTaskLimit } from "../models/task-limit.ts";
import { resolveRole } from "./config.ts";
import { defaultAdapters } from "./registry.ts";
import {
	HARNESS_KINDS,
	type HarnessAdapter,
	type HarnessDone,
	type HarnessFailed,
	type HarnessesConfig,
	type HarnessJobHandle,
	type HarnessJobSource,
	type HarnessKind,
	type HarnessObserver,
	type HarnessRequest,
	type HarnessResult,
	type HarnessStatus,
	type ResolvedRoleHarness,
	type RoleName,
} from "./types.ts";

export { RetryLater };

export type HarnessLogger = {
	warn(fields: Record<string, unknown>, msg: string): void;
};

const NOOP_JOB: HarnessJobHandle = {
	running() {},
	waiting() {},
	activity() {},
	settle() {},
};

const NOOP_OBSERVER: HarnessObserver = {
	job: () => NOOP_JOB,
	wait: () => () => {},
};

const NOOP_LOGGER: HarnessLogger = {
	warn() {},
};

const StoredDoneSchema = z.object({
	status: z.literal("done"),
	data: z.unknown(),
	harness: z.enum(HARNESS_KINDS),
	model: z.string(),
	tokens: z.number(),
	reads: z.array(ReadSpanSchema),
	tracksReads: z.boolean(),
	calls: z.number(),
	sessionId: z.string().optional(),
});

function parseStoredDone<T>(raw: unknown, schema: z.ZodType<T>): HarnessDone<T> | undefined {
	if (raw === undefined) return undefined;
	const env = StoredDoneSchema.safeParse(raw);
	if (!env.success) return undefined;
	const data = schema.safeParse(env.data.data);
	if (!data.success) return undefined;
	return {
		status: "done",
		data: data.data,
		harness: env.data.harness,
		model: env.data.model,
		tokens: env.data.tokens,
		reads: env.data.reads,
		tracksReads: env.data.tracksReads,
		calls: env.data.calls,
		...(env.data.sessionId !== undefined ? { sessionId: env.data.sessionId } : {}),
	};
}

/** Max attempts (transient / rate-limit recovery) per single `run()` call. */
const MAX_ATTEMPTS = 4;
const MAX_COOLING_WAITS = 12;

function toAdmissionKind(k: string): FailureKind {
	if (k === "rate_limit" || k === "billing" || k === "auth" || k === "transient") return k;
	return "other";
}

export class HarnessRunner {
	readonly config: HarnessesConfig;
	readonly #admission: Admission;
	readonly #adapters: Readonly<Record<HarnessKind, HarnessAdapter>>;
	readonly #observer: HarnessObserver;
	readonly #logger: HarnessLogger;
	readonly #roleActive = new Map<RoleName, number>();
	readonly #roleQueue = new Map<RoleName, (() => void)[]>();

	constructor(
		config: HarnessesConfig,
		admission: Admission,
		adapters: Partial<Record<HarnessKind, HarnessAdapter>> = {},
		observer: HarnessObserver = NOOP_OBSERVER,
		logger: HarnessLogger = NOOP_LOGGER,
	) {
		this.config = config;
		this.#admission = admission;
		this.#adapters = { ...defaultAdapters(), ...adapters };
		this.#observer = observer;
		this.#logger = logger;
	}

	resolve(role: RoleName): ResolvedRoleHarness {
		return resolveRole(this.config, role);
	}

	adapter(kind: HarnessKind): HarnessAdapter {
		return this.#adapters[kind];
	}

	/** Tear down any active subprocesses owned by registered adapters (e.g., on SIGTERM or local Ctrl-C). */
	shutdown(): void {
		for (const a of Object.values(this.#adapters)) {
			a.shutdown?.();
		}
	}

	/** Check readiness of every harness actively referenced by at least one role (or a specific list of roles). */
	async checkReadiness(
		roles?: readonly RoleName[],
	): Promise<
		{ harness: HarnessKind; roles: RoleName[]; status: { ok: true } | { ok: false; what: string; fix: string } }[]
	> {
		const byHarness = new Map<HarnessKind, RoleName[]>();
		const list = roles ?? (Object.keys(this.config.roles) as RoleName[]);
		for (const r of list) {
			const h = this.config.roles[r].harness;
			byHarness.set(h, [...(byHarness.get(h) ?? []), r]);
		}
		const out: {
			harness: HarnessKind;
			roles: RoleName[];
			status: { ok: true } | { ok: false; what: string; fix: string };
		}[] = [];
		for (const [kind, rlist] of byHarness) {
			const status = await this.#adapters[kind].checkReady(this.config.harnesses[kind]);
			out.push({ harness: kind, roles: rlist, status });
		}
		return out;
	}

	/** One tiny real call per distinct harness + model behind `roles` (setup only: it uses a little quota). */
	async probe(roles: readonly RoleName[]): Promise<{ harness: HarnessKind; model: string; status: HarnessStatus }[]> {
		const targets = new Map<string, { harness: HarnessKind; model: string }>();
		for (const role of roles) {
			const { harness, model } = this.resolve(role);
			if (model) targets.set(`${harness}/${model}`, { harness, model });
		}
		return Promise.all(
			[...targets.values()].map(async (t) => {
				const adapter = this.#adapters[t.harness];
				const entry = this.config.harnesses[t.harness];
				const ready = await adapter.checkReady(entry);
				const status = ready.ok && adapter.probe ? await adapter.probe(entry, t.model) : ready;
				return { ...t, status };
			}),
		);
	}

	async #withRoleSlot<T>(role: RoleName, cap: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		const active = this.#roleActive.get(role) ?? 0;
		if (active >= cap) {
			await new Promise<void>((resolve, reject) => {
				const q = this.#roleQueue.get(role) ?? [];
				const wake = () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				};
				const onAbort = () => {
					const idx = q.indexOf(wake);
					if (idx >= 0) q.splice(idx, 1);
					reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
				};
				q.push(wake);
				this.#roleQueue.set(role, q);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		this.#roleActive.set(role, (this.#roleActive.get(role) ?? 0) + 1);
		try {
			return await fn();
		} finally {
			const next = Math.max(0, (this.#roleActive.get(role) ?? 1) - 1);
			this.#roleActive.set(role, next);
			const q = this.#roleQueue.get(role);
			const wake = q?.shift();
			if (wake) wake();
		}
	}

	async run<T>(runtime: AnyRuntime, req: HarnessRequest<T>, context: Context): Promise<HarnessResult<T>> {
		const resolved = this.resolve(req.role);
		// Include harness + model + effort in the key so changing harnesses.yml never reuses stale results.
		const routeTag = createHash("sha256").update(resolved.cacheKey).digest("hex").slice(0, 8);
		const fullKey = `${req.key}@${routeTag}`;
		const job = this.#observer.job(req.key);
		let source: HarnessJobSource = "ran";
		try {
			const res = await this.#runOnce(runtime, req, resolved, fullKey, context, job, (s) => {
				source = s;
			});
			job.settle(res.status, res.status === "done" ? { source, findings: req.found?.(res.data) ?? 0 } : { source });
			return res;
		} catch (e: unknown) {
			job.settle("failed", { source });
			throw e;
		}
	}

	async #runOnce<T>(
		runtime: AnyRuntime,
		req: HarnessRequest<T>,
		resolved: ResolvedRoleHarness,
		fullKey: string,
		context: Context,
		job: HarnessJobHandle,
		reusedFrom: (s: HarnessJobSource) => void,
	): Promise<HarnessResult<T>> {
		const adapter = this.#adapters[resolved.harness];
		const pool = resolved.pool;

		const doneKey = `harness:${fullKey}:result`;
		const memo = parseStoredDone(await runtime.memo(doneKey, context), req.schema);
		if (memo) {
			reusedFrom("replayed");
			return memo;
		}

		const saveDone = async (r: HarnessDone<T>): Promise<HarnessDone<T>> => {
			const json = JSON.parse(JSON.stringify(r)) as JsonObject;
			await runtime.memo(doneKey, json, context);
			await remember(runtime, fullKey, json, context);
			return r;
		};

		const carried = parseStoredDone(carriedSubagent(runtime.taskId, fullKey), req.schema);
		if (carried) {
			reusedFrom("carried");
			return saveDone(carried);
		}

		// Track settled failed rounds so a replay after crash never re-returns a settled failure.
		const failedKey = (n: number) => `harness:${fullKey}:failed:${n}`;
		let round = 0;
		while (await runtime.memo<boolean>(failedKey(round), context)) round++;
		const markFailedRound = async () => {
			await runtime.memo(failedKey(round), true, context);
			round++;
		};

		let cooled = 0;
		let retriedTransient = false;
		let lastFailure: HarnessFailed | undefined;

		for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
			// Check pool cooldown before acquiring a slot
			const coolUntil = this.#admission.coolingUntil(pool);
			if (coolUntil !== undefined) {
				const reason = this.#admission.coolingReason(pool) ?? "rate_limit";
				const wait = coolUntil - Date.now();
				const label = `${resolved.harness}/${resolved.model ?? resolved.role}`;
				if (wait <= IN_PROCESS_WAIT_MS && reason === "rate_limit") {
					job.waiting();
					const resume = this.#observer.wait(`${label} cooling down (${reason})`, coolUntil);
					try {
						await sleep(Math.max(1000, wait), undefined, { signal: runtime.signal });
					} finally {
						resume();
					}
					if (cooled++ < MAX_COOLING_WAITS) attempt--;
					continue;
				}
				throw new RetryLater(coolUntil, `${label} cooling down (${reason})`, { model: label });
			}

			const attemptKey = round || attempt ? `${fullKey}:r${round}a${attempt}` : fullKey;
			try {
				const res = await this.#withRoleSlot(
					req.role,
					resolved.concurrency,
					() =>
						withTaskLimit(runtime.taskId, pool, () =>
							this.#admission.with(
								pool,
								async () => {
									job.running();
									const out = await adapter.run(
										runtime,
										{
											...req,
											key: attemptKey,
											onRead: (p) => {
												job.activity(p);
												req.onRead?.(p);
											},
											signal: req.signal ?? runtime.signal,
										},
										resolved,
										context,
									);
									if (out.status === "done") {
										this.#admission.report(pool, { ok: true });
									} else {
										this.#admission.report(pool, {
											ok: false,
											message: out.detail,
											kind: toAdmissionKind(out.failureKind),
											...(out.retryAt !== undefined ? { resetAt: out.retryAt } : {}),
										});
									}
									return out;
								},
								runtime.signal,
							),
						),
					runtime.signal,
				);

				if (res.status === "done") return saveDone(res);
				lastFailure = res;
				await markFailedRound();
				this.#logger.warn(
					{ key: req.key, role: req.role, harness: resolved.harness, kind: res.failureKind, detail: res.detail },
					"harness job failed",
				);

				if (res.failureKind === "transient" && !retriedTransient) {
					retriedTransient = true;
					if (attempt < MAX_ATTEMPTS - 1) await sleep(2000 * (attempt + 1), undefined, { signal: runtime.signal });
					continue;
				}
				if (res.failureKind === "rate_limit" || res.failureKind === "billing" || res.failureKind === "auth") {
					// Next iteration reads the updated cooldown and either waits in-process or throws RetryLater.
					continue;
				}
				return res;
			} catch (e: unknown) {
				if (runtime.signal.aborted) throw e;
				if (e instanceof ProviderCooling) {
					if (cooled++ < MAX_COOLING_WAITS) attempt--;
					continue;
				}
				if (e instanceof RetryLater) throw e;
				const msg = errorMessage(e);
				const kind = this.#admission.report(pool, { ok: false, message: msg }) ?? "other";
				await markFailedRound();
				this.#logger.warn({ key: req.key, role: req.role, harness: resolved.harness, kind, msg }, "harness job threw");
				lastFailure = { status: "failed", failureKind: kind, detail: msg.slice(0, 300) };
				if (kind === "transient" && !retriedTransient) {
					retriedTransient = true;
					if (attempt < MAX_ATTEMPTS - 1) await sleep(2000 * (attempt + 1), undefined, { signal: runtime.signal });
					continue;
				}
				if (kind === "rate_limit" || kind === "billing" || kind === "auth") continue;
				return lastFailure;
			}
		}

		// After exhausting attempts, if the pool is still cooling down, surface RetryLater cleanly.
		const coolUntil = this.#admission.coolingUntil(pool);
		if (coolUntil !== undefined) {
			const label = `${resolved.harness}/${resolved.model ?? resolved.role}`;
			throw new RetryLater(coolUntil, lastFailure?.detail ?? `${label} cooling down`, { model: label });
		}
		return (
			lastFailure ?? {
				status: "unavailable",
				failureKind: "other",
				detail: `${resolved.harness}/${resolved.model ?? resolved.role}: exhausted attempts`,
			}
		);
	}
}
