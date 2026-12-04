/**
 * Quota-pool admission controller: every LLM harness invocation acquires a slot for its underlying subscription pool
 * (`claude`, `antigravity`, ...) before running.
 *   - concurrency cap per subscription pool;
 *   - rate-limit → exponential backoff cooldown (circuit open for that pool);
 *   - billing/auth errors → long cooldown, surfaced in Sentry / summary;
 *   - soft daily call ceiling for the Gemini Design Review API (embeddings + decisions).
 */
import { EMBED_DEFAULTS, MODEL_DEFAULTS } from "../config/constants.ts";
import { redactSecrets } from "../core/redact.ts";
import { captureDegraded, clearDegraded } from "../sentry.ts";

export type FailureKind = "rate_limit" | "billing" | "auth" | "transient" | "other";

export function classifyFailure(message: string): FailureKind {
	const m = message.toLowerCase();
	// exhausted balance / usage credits / quota first
	if (
		/claude code billing|usage credits|insufficient_quota|credit balance|exceeded your current quota|quota exhausted/.test(
			m,
		)
	)
		return "billing";
	if (/\b429\b|rate.?limit|too many requests|usage[ _]limit|quota[ _]exceeded|overloaded|resource_exhausted/.test(m))
		return "rate_limit";
	if (/billing|payment/.test(m)) return "billing";
	if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|not logged in|login|expired token|refresh/.test(m))
		return "auth";
	if (/timeout|timed out|econnreset|socket hang up|\b5\d\d\b|network/.test(m)) return "transient";
	return "other";
}

/** A "retry after N seconds" hint in a provider error, as an absolute time (bounded to a day). */
export function retryAfterHint(message: string, now: number): number | undefined {
	const toMs = (n: number, unit = "s") => {
		const u = unit.toLowerCase();
		return u === "ms" ? n : u.startsWith("m") ? n * 60_000 : n * 1000;
	};
	let ms: number | undefined;
	const header = /retry[-_ ]after["':\s]*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i.exec(message);
	if (header) ms = toMs(Number(header[1]), header[2]);
	else {
		const prose =
			/try again in\s+(?:(\d+)\s*(?:m|min|minutes)\s*(?=\d))?(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)?\b/i.exec(
				message,
			);
		if (prose) ms = (prose[1] ? Number(prose[1]) * 60_000 : 0) + toMs(Number(prose[2]), prose[3]);
	}
	return ms !== undefined && Number.isFinite(ms) && ms > 0 && ms <= 24 * 3600_000
		? now + Math.max(ms, 2_000)
		: undefined;
}

/**
 * Thrown when a harness pool is cooling down for longer than an in-process wait. What a task does with it (wait it
 * out, or stop and say so) is `src/durable/unavailable.ts`'s decision.
 */
export class RetryLater extends Error {
	readonly retryAt: number;
	/** The harness/model that is unavailable (for user-facing messages). */
	readonly model: string | undefined;
	/** `retryAt` is a guess (no reset time was given), not the provider's reset time. */
	readonly estimated: boolean;
	constructor(retryAt: number, reason: string, opts: { model?: string; estimated?: boolean } = {}) {
		super(`model unavailable until ${new Date(retryAt).toISOString()}: ${reason}`);
		this.name = "RetryLater";
		this.retryAt = retryAt;
		this.model = opts.model;
		this.estimated = opts.estimated ?? false;
	}
}

/**
 * Thrown by `with()` when a pool's circuit opened while the call waited for a slot.
 */
export class ProviderCooling extends RetryLater {
	constructor(pool: string, retryAt: number, reason: string) {
		super(retryAt, `${pool} cooling down (${reason})`, { model: pool });
		this.name = "ProviderCooling";
	}
}

type PoolState = {
	inFlight: number;
	coolUntil: number;
	reason?: FailureKind;
	waiters: (() => void)[];
	/** Rate limits in a row (reset by a success): each one backs off longer. */
	limited: number;
};

/** The longest wait for a model a review sits out in process; anything longer ends the phase with `RetryLater`. */
export const IN_PROCESS_WAIT_MS = 120_000;

/**
 * Cooldown after the `n`th rate limit in a row (1-based): 15s, 30s, 60s, then 2 min, jittered by up to 20%.
 */
export function rateLimitBackoff(n: number, random: () => number = Math.random): number {
	const base = Math.min(IN_PROCESS_WAIT_MS, 15_000 * 2 ** Math.max(0, n - 1));
	return Math.round(base * (1 - 0.2 * random()));
}

export type AdmissionOptions = {
	readonly caps?: Readonly<Record<string, number>>;
	readonly geminiDailyCalls?: number;
};

export class Admission {
	readonly #caps: Record<string, number>;
	readonly #state = new Map<string, PoolState>();
	readonly #geminiDailyCalls: number;
	#geminiCallsToday = 0;
	#geminiDay = new Date().toISOString().slice(0, 10);

	constructor(opts: AdmissionOptions = {}) {
		this.#caps = { ...MODEL_DEFAULTS.poolCaps, ...opts.caps };
		this.#geminiDailyCalls = opts.geminiDailyCalls ?? EMBED_DEFAULTS.geminiDailyCalls;
	}

	#st(pool: string): PoolState {
		let s = this.#state.get(pool);
		if (!s) {
			s = { inFlight: 0, coolUntil: 0, waiters: [], limited: 0 };
			this.#state.set(pool, s);
		}
		return s;
	}

	cap(pool: string): number {
		return this.#caps[pool] ?? 2;
	}

	/** When `pool`'s circuit closes again, or undefined when it isn't cooling down. */
	coolingUntil(pool: string): number | undefined {
		const s = this.#st(pool);
		return s.coolUntil > Date.now() ? s.coolUntil : undefined;
	}

	coolingReason(pool: string): FailureKind | undefined {
		const s = this.#st(pool);
		return s.coolUntil > Date.now() ? s.reason : undefined;
	}

	/** Consume `n` calls against today's (UTC) Gemini Design Review ceiling; throws when exceeded. */
	consumeGeminiCalls(n = 1): void {
		const day = new Date().toISOString().slice(0, 10);
		if (day !== this.#geminiDay) {
			this.#geminiDay = day;
			this.#geminiCallsToday = 0;
		}
		if (this.#geminiCallsToday + n > this.#geminiDailyCalls) {
			throw new Error(`daily Gemini API call limit reached (${this.#geminiDailyCalls}/day)`);
		}
		this.#geminiCallsToday += n;
	}

	/** Run `fn` holding a concurrency slot for `pool`. */
	async with<T>(pool: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const s = this.#st(pool);
		const cap = this.cap(pool);
		signal?.throwIfAborted();
		while (s.inFlight >= cap) {
			await new Promise<void>((resolve, reject) => {
				const wake = () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				};
				const onAbort = () => {
					const i = s.waiters.indexOf(wake);
					if (i >= 0) s.waiters.splice(i, 1);
					reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted")));
				};
				s.waiters.push(wake);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		if (signal?.aborted || s.coolUntil > Date.now()) {
			if (s.inFlight < cap) s.waiters.shift()?.();
			signal?.throwIfAborted();
			throw new ProviderCooling(pool, s.coolUntil, s.reason ?? "cooling down");
		}
		s.inFlight++;
		try {
			return await fn();
		} finally {
			s.inFlight--;
			s.waiters.shift()?.();
		}
	}

	/** Record an outcome for `pool`; failures may open its circuit. */
	report(
		pool: string,
		outcome: { ok: true } | { ok: false; message: string; kind?: FailureKind; resetAt?: number },
	): FailureKind | undefined {
		if (outcome.ok) {
			this.#st(pool).limited = 0;
			clearDegraded(`pool.auth.${pool}`);
			clearDegraded(`pool.billing.${pool}`);
			return undefined;
		}
		const kind = outcome.kind ?? classifyFailure(outcome.message);
		const s = this.#st(pool);
		const now = Date.now();
		let until: number;
		if (kind === "rate_limit") {
			if (now >= s.coolUntil) s.limited++;
			const hint = outcome.resetAt ?? retryAfterHint(outcome.message, now);
			until = hint === undefined ? now + 5 * 60_000 : Math.max(hint, now + rateLimitBackoff(s.limited));
		} else if (kind === "billing") until = now + 6 * 3600_000;
		else if (kind === "auth") until = now + 30 * 60_000;
		else return kind;
		if (until > s.coolUntil) {
			s.coolUntil = until;
			s.reason = kind;
			if (kind === "auth" || kind === "billing") {
				captureDegraded(`pool.${kind}.${pool}`, `harness pool ${pool} stopped (${kind})`, {
					component: "models.admission",
					level: "error",
					tags: { pool, failureKind: kind },
					extra: {
						coolingUntil: new Date(until).toISOString(),
						detail: redactSecrets(outcome.message).slice(0, 300),
					},
				});
			}
		}
		return kind;
	}

	snapshot(): Record<string, { inFlight: number; coolingUntil: string | null; reason: string | null }> {
		const out: Record<string, { inFlight: number; coolingUntil: string | null; reason: string | null }> = {};
		for (const [p, s] of this.#state)
			out[p] = {
				inFlight: s.inFlight,
				coolingUntil: s.coolUntil > Date.now() ? new Date(s.coolUntil).toISOString() : null,
				reason: s.reason ?? null,
			};
		return out;
	}
}
