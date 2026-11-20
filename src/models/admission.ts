/**
 * Admission controller per provider account: every model-using unit of work (subagent run, lead turn, reply,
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

	#budgetOk(provider: string): boolean {
		if (!API_KEY_PROVIDERS.has(provider)) return true;
		const day = new Date().toISOString().slice(0, 10);
		if (day !== this.#spentDay) {
			this.#spentDay = day;
			this.#spentToday = 0;
		}
		return this.#spentToday < this.#dailyApiBudgetUsd;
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
			if (exclude.has(ref.provider)) continue;
			const s = this.#st(ref.provider);
			if (s.coolUntil > Date.now()) {
				reasons.push(`${ref.provider}: cooling down (${s.reason}) until ${new Date(s.coolUntil).toISOString()}`);
				retryAt = retryAt === undefined ? s.coolUntil : Math.min(retryAt, s.coolUntil);
				continue;
			}
			if (!(await this.#isConfigured(ref.provider))) {
				reasons.push(`${ref.provider}: not configured`);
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

	/** Run `fn` holding a concurrency slot for `provider`. */
	async with<T>(provider: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const s = this.#st(provider);
		const cap = this.#caps[provider] ?? 2;
		while (s.inFlight >= cap) {
			await new Promise<void>((resolve, reject) => {
				s.waiters.push(resolve);
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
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
		outcome: { ok: true; usd?: number } | { ok: false; message: string; resetAt?: number },
	): FailureKind | undefined {
		if (outcome.ok) {
			if (outcome.usd && API_KEY_PROVIDERS.has(provider)) this.#spentToday += outcome.usd;
			return undefined;
		}
		const kind = classifyFailure(outcome.message);
		const s = this.#st(provider);
		const now = Date.now();
		if (kind === "rate_limit") s.coolUntil = outcome.resetAt ?? now + 5 * 60_000;
		else if (kind === "billing") s.coolUntil = now + 6 * 3600_000;
		else if (kind === "auth") s.coolUntil = now + 30 * 60_000;
		else return kind;
		s.reason = kind;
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
