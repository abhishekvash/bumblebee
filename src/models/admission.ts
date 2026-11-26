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
import { MODEL_DEFAULTS, type ProviderId } from "../config/constants.ts";
import { redactSecrets } from "../core/redact.ts";
import { captureDegraded, clearDegraded } from "../sentry.ts";
import { DEFAULT_ROLES, type ModelRef, type Role, type RoleSpec } from "./index.ts";

export type FailureKind = "rate_limit" | "billing" | "auth" | "transient" | "other";

const API_KEY_PROVIDERS: ReadonlySet<ProviderId> = new Set(["openai", "anthropic"]);

/** Whether a provider bills each call (an API key) rather than a subscription login, whose calls cost nothing each. */
export const billedPerCall = (provider: string): boolean => API_KEY_PROVIDERS.has(provider as ProviderId);

export function classifyFailure(message: string): FailureKind {
	const m = message.toLowerCase();
	// an exhausted balance or quota first: those 429s are billing stops
	if (/claude code billing|usage credits|insufficient_quota|credit balance|exceeded your current quota/.test(m))
		return "billing";
	// then rate limits, before the generic billing words: OpenAI's per-minute 429 ("Rate limit reached … tokens per
	// min … try again in 1.6s") also says "add a payment method … /account/billing", and is not a billing stop
	if (/\b429\b|rate.?limit|too many requests|usage[ _]limit|quota[ _]exceeded|overloaded/.test(m)) return "rate_limit";
	if (/billing|payment/.test(m)) return "billing";
	if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|not logged in|login|expired token|refresh/.test(m))
		return "auth";
	if (/timeout|econnreset|socket hang up|\b5\d\d\b|network/.test(m)) return "transient";
	return "other";
}

/** A "retry after N seconds" hint in a provider error, as an absolute time (bounded to a day). */
export function retryAfterHint(message: string, now: number): number | undefined {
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

/**
 * Thrown when a role's model is cooling down for longer than an in-process wait. What a task does with it (wait it
 * out, or stop and say so) is `src/durable/unavailable.ts`'s decision.
 */
export class RetryLater extends Error {
	readonly retryAt: number;
	/** The model that is unavailable, as `provider/model` (for the message people read). */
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
 * Thrown by `with()` when the provider's circuit opened while the call waited for a slot. `runSubagent` picks again;
 * other callers let it end the phase in a durable sleep like any RetryLater.
 */
export class ProviderCooling extends RetryLater {
	constructor(provider: ProviderId, retryAt: number, reason: string) {
		super(retryAt, `${provider} cooling down (${reason})`, { model: provider });
		this.name = "ProviderCooling";
	}
}

type ProviderState = {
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
 * The cooldown after the `n`th rate limit in a row (1-based): 15s, 30s, 60s, then 2 min, each up to 20% shorter at
 * random so calls that were refused together don't retry together, and never past `IN_PROCESS_WAIT_MS` (a rate limit
 * is sat out, not a reason to stop the review). A provider's "try again in 1.9s" is a floor, not the wait: a
 * per-minute cap shared with other work (OCR fills OpenAI's) refuses an immediate retry again.
 */
export function rateLimitBackoff(n: number, random: () => number = Math.random): number {
	const base = Math.min(IN_PROCESS_WAIT_MS, 15_000 * 2 ** Math.max(0, n - 1));
	return Math.round(base * (1 - 0.2 * random()));
}

export type AdmissionOptions = {
	readonly caps?: Partial<Record<ProviderId, number>>;
	/** Opus's slots on both its routes (the Claude login and the API), over `caps`. */
	readonly opusSlots?: number;
	readonly dailyApiBudgetUsd?: number;
	readonly roles?: Record<Role, RoleSpec>;
	readonly disabledProviders?: readonly ProviderId[];
};

export class Admission {
	readonly #models: MutableModels;
	readonly #caps: Record<ProviderId, number>;
	readonly #roles: Record<Role, RoleSpec>;
	readonly #disabled: ReadonlySet<ProviderId>;
	readonly #state = new Map<ProviderId, ProviderState>();
	readonly #dailyApiBudgetUsd: number;
	#spentToday = 0;
	#spentDay = new Date().toISOString().slice(0, 10);
	readonly #configured = new Map<ProviderId, { at: number; ok: boolean }>();

	constructor(models: MutableModels, opts: AdmissionOptions = {}) {
		this.#models = models;
		this.#caps = {
			...MODEL_DEFAULTS.providerCaps,
			...opts.caps,
			...(opts.opusSlots ? { "claude-code": opts.opusSlots, anthropic: opts.opusSlots } : {}),
		};
		this.#roles = opts.roles ?? DEFAULT_ROLES;
		this.#disabled = new Set(opts.disabledProviders ?? []);
		this.#dailyApiBudgetUsd = opts.dailyApiBudgetUsd ?? MODEL_DEFAULTS.dailyApiBudgetUsd;
	}

	#st(p: ProviderId): ProviderState {
		let s = this.#state.get(p);
		if (!s) {
			s = { inFlight: 0, coolUntil: 0, waiters: [], limited: 0 };
			this.#state.set(p, s);
		}
		return s;
	}

	async #isConfigured(provider: ProviderId): Promise<boolean> {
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

	#budgetOk(provider: ProviderId): boolean {
		if (!API_KEY_PROVIDERS.has(provider)) return true;
		return this.#today() < this.#dailyApiBudgetUsd;
	}

	/**
	 * How many of `role`'s conversations can run at once: the slot cap of the first usable provider in its chain. A
	 * stage's pool runs this wide; admission still queues each call, so a fallback with fewer slots just waits.
	 */
	/** Whether `role`'s calls are billed per call: its first usable route (disabled providers skipped) is an API key. */
	billed(role: Role): boolean {
		const chain = this.#roles[role].chain;
		return billedPerCall((chain.find((r) => !this.#disabled.has(r.provider)) ?? chain[0]).provider);
	}

	width(role: Role): number {
		const chain = this.#roles[role].chain;
		const ref = chain.find((r) => !this.#disabled.has(r.provider)) ?? chain[0];
		return this.#caps[ref.provider];
	}

	/** When `provider`'s circuit closes again, or undefined when it isn't cooling down. */
	coolingUntil(provider: ProviderId): number | undefined {
		const s = this.#st(provider);
		return s.coolUntil > Date.now() ? s.coolUntil : undefined;
	}

	/** Resolve a tier to the first usable model, skipping providers that are cooling down / unconfigured / over budget. */
	async pick(
		role: Role,
		exclude: ReadonlySet<ProviderId> = new Set(),
	): Promise<
		| { model: ModelRef; fallback: boolean; thinking: RoleSpec["thinking"]; retryAt?: number }
		| { unavailable: string; retryAt?: number; model?: string }
	> {
		const reasons: string[] = [];
		const chain = this.#roles[role].chain.filter((r) => !this.#disabled.has(r.provider));
		let retryAt: number | undefined;
		/** The model whose cooldown ends first: the one the role waits for. */
		let waitingFor: string | undefined;
		const cooling = (ref: ModelRef, until: number) => {
			if (retryAt !== undefined && retryAt <= until) return;
			retryAt = until;
			waitingFor = `${ref.provider}/${ref.modelId}`;
		};
		for (const [i, ref] of chain.entries()) {
			const s = this.#st(ref.provider);
			if (exclude.has(ref.provider)) {
				// not selectable now, but its cooldown still says when the role can run again
				if (s.coolUntil > Date.now()) cooling(ref, s.coolUntil);
				continue;
			}
			if (s.coolUntil > Date.now()) {
				reasons.push(
					`${ref.provider}: cooling down (${s.reason ?? "unknown"}) until ${new Date(s.coolUntil).toISOString()}`,
				);
				cooling(ref, s.coolUntil);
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
			return {
				model: ref,
				fallback: i > 0 && API_KEY_PROVIDERS.has(ref.provider),
				thinking: this.#roles[role].thinking,
			};
		}
		return {
			unavailable: reasons.join("; ") || "no providers configured",
			...(retryAt !== undefined ? { retryAt } : {}),
			...(waitingFor !== undefined ? { model: waitingFor } : {}),
		};
	}

	/**
	 * A provider was (re)authorized (admin login): forget the cached auth check and lift an auth/billing stop, so the
	 * next call uses the new credentials instead of waiting out the old cooldown. A rate-limit cooldown stays.
	 */
	authorized(provider: ProviderId): void {
		this.#configured.delete(provider);
		const s = this.#st(provider);
		if (s.reason === "auth" || s.reason === "billing") {
			s.coolUntil = 0;
			delete s.reason;
		}
		clearDegraded(`provider.auth.${provider}`);
		clearDegraded(`provider.billing.${provider}`);
	}

	/** Run `fn` holding a concurrency slot for `provider`. */
	async with<T>(provider: ProviderId, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const s = this.#st(provider);
		const cap = this.#caps[provider];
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
					reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted")));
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
		provider: ProviderId,
		outcome: { ok: true; usd?: number } | { ok: false; message: string; resetAt?: number; usd?: number },
	): FailureKind | undefined {
		// failed calls can have spent tokens too
		if (outcome.usd && API_KEY_PROVIDERS.has(provider)) this.#spentToday = this.#today() + outcome.usd;
		if (outcome.ok) {
			this.#st(provider).limited = 0;
			clearDegraded(`provider.auth.${provider}`);
			clearDegraded(`provider.billing.${provider}`);
			return undefined;
		}
		const kind = classifyFailure(outcome.message);
		const s = this.#st(provider);
		const now = Date.now();
		let until: number;
		if (kind === "rate_limit") {
			// one streak step per cooldown: calls refused together (one per-minute window) are one rate limit, not many
			if (now >= s.coolUntil) s.limited++;
			// a reset time or a short "try again in" is a floor under the backoff; no hint at all keeps the 5 minutes
			const hint = outcome.resetAt ?? retryAfterHint(outcome.message, now);
			until = hint === undefined ? now + 5 * 60_000 : Math.max(hint, now + rateLimitBackoff(s.limited));
		} else if (kind === "billing") until = now + 6 * 3600_000;
		else if (kind === "auth") until = now + 30 * 60_000;
		else return kind;
		// never shorten a cooldown another call opened (a billing stop must not be replaced by a 5-minute rate limit)
		if (until > s.coolUntil) {
			s.coolUntil = until;
			s.reason = kind;
			if (kind === "auth" || kind === "billing") {
				captureDegraded(`provider.${kind}.${provider}`, `model provider ${provider} stopped (${kind})`, {
					component: "models.admission",
					level: "error",
					tags: { provider, failureKind: kind },
					extra: {
						coolingUntil: new Date(until).toISOString(),
						detail: redactSecrets(outcome.message).slice(0, 300),
					},
				});
			}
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
