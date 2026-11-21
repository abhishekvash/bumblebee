/**
 * Admission controller per provider account: every model-using unit of work (subagent run, design turn, reply,
 * classifier call) acquires a slot here first.
 *   - concurrency cap per provider;
 *   - 429/rate-limit → cooldown with remembered reset time (circuit open for that provider);
 *   - billing/auth errors are separated from transient ones (long cooldown, surfaced in the summary);
 *   - tier chains: pick the first provider in the chain that is configured and not cooling down;
 *   - API-key providers only within a daily spend ceiling.
 */
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { type ModelRef, ROLES, type Role } from "./index.ts";

export type FailureKind = "rate_limit" | "billing" | "auth" | "transient" | "other";

const API_KEY_PROVIDERS = new Set(["openai", "anthropic"]);

export function classifyFailure(message: string): FailureKind {
	const m = message.toLowerCase();
	if (/claude code billing|usage credits|insufficient_quota|billing|payment|credit balance/.test(m)) return "billing";
	if (/\b429\b|rate.?limit|too many requests|usage limit|quota exceeded|overloaded/.test(m)) return "rate_limit";
	if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|not logged in|login|expired token|refresh/.test(m))
		return "auth";
	if (/timeout|econnreset|socket hang up|\b5\d\d\b|network/.test(m)) return "transient";
	return "other";
}

/** A "retry after N seconds" hint in a provider error, as an absolute time (bounded to a day). */
function retryAfterHint(message: string, now: number): number | undefined {
	// "Retry-After: 30", or OpenAI's prose: "Please try again in 649ms" / "in 1.33s" / "in 2m10s" / "in 3m"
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
	// a short pause (with a floor) beats the 5-minute default: per-minute token limits clear in seconds
	return ms !== undefined && Number.isFinite(ms) && ms > 0 && ms <= 24 * 3600_000
		? now + Math.max(ms, 2_000)
		: undefined;
}

/** Thrown when a role's model is cooling down for longer than an in-process wait; review phases turn it into a durable sleep. */
export class RetryLater extends Error {
	readonly retryAt: number;
	constructor(retryAt: number, reason: string) {
		super(`model unavailable until ${new Date(retryAt).toISOString()}: ${reason}`);
		this.retryAt = retryAt;
	}
}

/**
 * Thrown by `with()` when the provider's circuit opened while the call waited for a slot. `runSubagent` picks again;
 * other callers let it end the phase in a durable sleep like any RetryLater.
 */
export class ProviderCooling extends RetryLater {
	constructor(provider: string, retryAt: number, reason: string) {
		super(retryAt, `${provider} cooling down (${reason})`);
	}
}

type ProviderState = { inFlight: number; coolUntil: number; reason?: string; waiters: (() => void)[] };

export class Admission {
	readonly #models: MutableModels;
	readonly #caps: Record<string, number>;
	readonly #state = new Map<string, ProviderState>();
	readonly #dailyApiBudgetUsd: number;
	#spentToday = 0;
	#spentDay = new Date().toISOString().slice(0, 10);
	readonly #configured = new Map<string, { at: number; ok: boolean }>();

	constructor(models: MutableModels, opts: { caps?: Record<string, number>; dailyApiBudgetUsd?: number } = {}) {
		this.#models = models;
		this.#caps = { "openai-codex": 4, "claude-code": 2, openai: 4, anthropic: 4, typesafe: 8, ...opts.caps };
		this.#dailyApiBudgetUsd = opts.dailyApiBudgetUsd ?? 20;
	}

	#st(p: string): ProviderState {
		let s = this.#state.get(p);
		if (!s) {
			s = { inFlight: 0, coolUntil: 0, waiters: [] };
			this.#state.set(p, s);
		}
		return s;
	}

	async #isConfigured(provider: string): Promise<boolean> {
		const c = this.#configured.get(provider);
		if (c && Date.now() - c.at < 60_000) return c.ok;
		const ok = (await this.#models.checkAuth(provider).catch(() => undefined)) !== undefined;
		this.#configured.set(provider, { at: Date.now(), ok });
		return ok;
	}

	/** Today's (UTC) API spend; rolls over at midnight for both reads and writes. */
	#today(): number {
		const day = new Date().toISOString().slice(0, 10);
		if (day !== this.#spentDay) {
			this.#spentDay = day;
			this.#spentToday = 0;
		}
		return this.#spentToday;
	}

	#budgetOk(provider: string): boolean {
		if (!API_KEY_PROVIDERS.has(provider)) return true;
		return this.#today() < this.#dailyApiBudgetUsd;
	}

	/** When `provider`'s circuit closes again, or undefined when it isn't cooling down. */
	coolingUntil(provider: string): number | undefined {
		const s = this.#st(provider);
		return s.coolUntil > Date.now() ? s.coolUntil : undefined;
	}

	/** Resolve a tier to the first usable model, skipping providers that are cooling down / unconfigured / over budget. */
	async pick(
		role: Role,
		exclude: ReadonlySet<string> = new Set(),
	): Promise<
		| { model: ModelRef; fallback: boolean; thinking: (typeof ROLES)[Role]["thinking"]; retryAt?: number }
		| { unavailable: string; retryAt?: number }
	> {
		const reasons: string[] = [];
		const disabled = new Set((process.env.BB_DISABLE_PROVIDERS ?? "").split(",").filter(Boolean));
		const chain = ROLES[role].chain.filter((r) => !disabled.has(r.provider));
		let retryAt: number | undefined;
		for (const [i, ref] of chain.entries()) {
			const s = this.#st(ref.provider);
			if (exclude.has(ref.provider)) {
				// not selectable now, but its cooldown still says when the role can run again
				if (s.coolUntil > Date.now()) retryAt = retryAt === undefined ? s.coolUntil : Math.min(retryAt, s.coolUntil);
				continue;
			}
			if (s.coolUntil > Date.now()) {
				reasons.push(`${ref.provider}: cooling down (${s.reason}) until ${new Date(s.coolUntil).toISOString()}`);
				retryAt = retryAt === undefined ? s.coolUntil : Math.min(retryAt, s.coolUntil);
				continue;
			}
			if (!(await this.#isConfigured(ref.provider))) {
				reasons.push(`${ref.provider}: not configured`);
				continue;
			}
			if (!this.#models.getModel(ref.provider, ref.modelId)) {
				reasons.push(`${ref.provider}: model ${ref.modelId} not available`);
				continue;
			}
			if (!this.#budgetOk(ref.provider)) {
				reasons.push(`${ref.provider}: daily API budget reached`);
				continue;
			}
			return { model: ref, fallback: i > 0 && API_KEY_PROVIDERS.has(ref.provider), thinking: ROLES[role].thinking };
		}
		return {
			unavailable: reasons.join("; ") || "no providers configured",
			...(retryAt !== undefined ? { retryAt } : {}),
		};
	}

	/**
	 * A provider was (re)authorized (admin login): forget the cached auth check and lift an auth/billing stop, so the
	 * next call uses the new credentials instead of waiting out the old cooldown. A rate-limit cooldown stays.
	 */
	authorized(provider: string): void {
		this.#configured.delete(provider);
		const s = this.#st(provider);
		if (s.reason === "auth" || s.reason === "billing") {
			s.coolUntil = 0;
			s.reason = undefined;
		}
	}

	/** Run `fn` holding a concurrency slot for `provider`. */
	async with<T>(provider: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const s = this.#st(provider);
		const cap = this.#caps[provider] ?? 2;
		signal?.throwIfAborted();
		while (s.inFlight >= cap) {
			await new Promise<void>((resolve, reject) => {
				const wake = () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				};
				// a cancelled waiter leaves the queue, so a released slot wakes a live one
				const onAbort = () => {
					const i = s.waiters.indexOf(wake);
					if (i >= 0) s.waiters.splice(i, 1);
					reject(signal?.reason);
				};
				s.waiters.push(wake);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		// a woken waiter that won't take the slot passes its wakeup on, or the queue stalls with free slots
		if (signal?.aborted || s.coolUntil > Date.now()) {
			if (s.inFlight < cap) s.waiters.shift()?.();
			signal?.throwIfAborted();
			// the circuit may have opened while this call queued
			throw new ProviderCooling(provider, s.coolUntil, s.reason ?? "cooling down");
		}
		s.inFlight++;
		try {
			return await fn();
		} finally {
			s.inFlight--;
			s.waiters.shift()?.();
		}
	}

	/** Record an outcome; failures may open the provider's circuit. */
	report(
		provider: string,
		outcome: { ok: true; usd?: number } | { ok: false; message: string; resetAt?: number; usd?: number },
	): FailureKind | undefined {
		// failed calls can have spent tokens too
		if (outcome.usd && API_KEY_PROVIDERS.has(provider)) this.#spentToday = this.#today() + outcome.usd;
		if (outcome.ok) return undefined;
		const kind = classifyFailure(outcome.message);
		const s = this.#st(provider);
		const now = Date.now();
		let until: number;
		if (kind === "rate_limit") until = outcome.resetAt ?? retryAfterHint(outcome.message, now) ?? now + 5 * 60_000;
		else if (kind === "billing") until = now + 6 * 3600_000;
		else if (kind === "auth") until = now + 30 * 60_000;
		else return kind;
		// never shorten a cooldown another call opened (a billing stop must not be replaced by a 5-minute rate limit)
		if (until > s.coolUntil) {
			s.coolUntil = until;
			s.reason = kind;
		}
		this.#configured.delete(provider);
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
