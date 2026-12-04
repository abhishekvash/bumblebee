/**
 * Gemini Decisions API (`gemini-decision-1`) client for design review triage and candidate screening.
 * Mirrors `~/.agents/skills/design-review/scripts/code_search.py` (`decide`, `cmd_triage_diff`, `screen`).
 * Fails open cleanly when `GEMINI_API_KEY` is unset or the Decisions endpoint is unavailable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { EMBED_DEFAULTS } from "../../config/constants.ts";
import { errorMessage, isRecord, isTransientNetworkError } from "../../core/errors.ts";
import { must } from "../../core/must.ts";

const QuestionDefSchema = z.object({
	type: z.string(),
	instructions: z.string(),
	criteria: z.unknown().optional(),
});
const QuestionSetSchema = z.record(z.string(), z.union([QuestionDefSchema, z.string()]));

const DecisionQuestionsSchema = z.object({
	_weights: z.object({
		relation: z.number(),
		extractable: z.number(),
		shared_knowledge: z.number(),
	}),
	_tiers: z.object({
		drop: z.number(),
		strong: z.number(),
		light_max: z.number(),
		full_min: z.number(),
	}),
	"diff-triage": QuestionSetSchema,
	"pick-best": QuestionSetSchema,
	"pair-screen": QuestionSetSchema,
});

type QuestionSetName = "diff-triage" | "pick-best" | "pair-screen";

const Q = DecisionQuestionsSchema.parse(
	JSON.parse(readFileSync(join(import.meta.dirname, "decision-questions.json"), "utf8")),
);

const PICK_MAX = 15;
const EXPORT_RE =
	/^export\s+(?:default\s+)?(?:async\s+)?(function\*?|const|let|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const PY_DEF_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;
const GO_DECL_RE = /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z]\w*)/;

type Answers = Record<
	string,
	{ noul?: number; score?: number; choice?: string; probabilities?: Record<string, number> }
>;

function questionSet(name: QuestionSetName): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [id, q] of Object.entries(Q[name])) {
		if (id.startsWith("_") || typeof q === "string") continue;
		out[id] = q;
	}
	return out;
}

function val(ans: Answers, id: string): number {
	const a = ans[id];
	if (!a) return 0;
	if (typeof a.noul === "number" && Number.isFinite(a.noul)) return a.noul;
	if (typeof a.score === "number" && Number.isFinite(a.score)) return a.score;
	return 0;
}

export type DecisionClientOptions = {
	readonly apiKey?: string;
	readonly baseUrl?: string;
	readonly model?: string;
	readonly signal?: AbortSignal;
	readonly consumeCall?: () => void;
};

export type TriageResult = {
	tier: "skip" | "light" | "full";
	structure?: number;
	new_abstraction?: number;
	touches_shared?: number;
	reason?: string;
};

export type ScreenedHit = {
	file: string;
	start: number;
	end: number;
	p?: number;
	relation?: number;
	shared_knowledge?: number;
	extractable?: number;
	composite?: number;
	tier: "strong" | "review" | "drop";
	kind?: "knowledge" | "logic";
	capped?: boolean;
	inPr?: boolean;
};

export type ScreenResult = {
	screened: boolean;
	reason?: string;
	pick?: { any_match: number; best?: string; probabilities: Record<string, number> };
	ranked: ScreenedHit[];
};

export class GeminiDecisions {
	readonly #apiKey: string | undefined;
	readonly #baseUrl: string;
	readonly #model: string;
	readonly #signal: AbortSignal | undefined;
	readonly #consumeCall: (() => void) | undefined;

	constructor(opts: DecisionClientOptions = {}) {
		this.#apiKey = opts.apiKey || undefined;
		this.#baseUrl = (opts.baseUrl ?? EMBED_DEFAULTS.geminiBaseUrl).replace(/\/+$/, "");
		this.#model = opts.model ?? EMBED_DEFAULTS.decisionModel;
		this.#signal = opts.signal;
		this.#consumeCall = opts.consumeCall;
	}

	get enabled(): boolean {
		return !!this.#apiKey;
	}

	async decide(
		set: QuestionSetName,
		state: Record<string, unknown>,
		override?: Record<string, unknown>,
	): Promise<Answers> {
		if (!this.#apiKey) throw new Error("GEMINI_API_KEY is not set");
		const url = `${this.#baseUrl}/decisions`;
		const payload = {
			model: this.#model,
			input: JSON.stringify(state, null, 2),
			questions: { ...questionSet(set), ...override },
		};
		for (let attempt = 0; ; attempt++) {
			this.#signal?.throwIfAborted();
			this.#consumeCall?.();
			const signal = this.#signal
				? AbortSignal.any([this.#signal, AbortSignal.timeout(30_000)])
				: AbortSignal.timeout(30_000);
			try {
				const res = await fetch(url, {
					method: "POST",
					headers: { "x-goog-api-key": this.#apiKey, "content-type": "application/json" },
					body: JSON.stringify(payload),
					signal,
				});
				if (res.ok) {
					const raw: unknown = await res.json();
					if (isRecord(raw) && isRecord(raw.answers)) return raw.answers as Answers;
					throw new Error("gemini decisions response missing answers");
				}
				const detail = (await res.text()).slice(0, 300);
				if ((res.status === 429 || res.status >= 500) && attempt < 3) {
					await delay(1500 * 2 ** attempt, undefined, this.#signal ? { signal: this.#signal } : undefined);
					continue;
				}
				throw new Error(`HTTP ${res.status}: ${detail}`);
			} catch (e: unknown) {
				if (this.#signal?.aborted) throw e;
				if (attempt < 2 && isTransientNetworkError(e)) {
					await delay(1500 * 2 ** attempt, undefined, this.#signal ? { signal: this.#signal } : undefined);
					continue;
				}
				throw e;
			}
		}
	}

	async triage(stat: string, diffU0: string): Promise<TriageResult> {
		const hunks: string[] = [];
		const added: string[] = [];
		let cur = "";
		for (const line of diffU0.split("\n")) {
			if (line.startsWith("+++ ")) cur = line.startsWith("+++ b/") ? line.slice(6) : line.slice(4);
			else if (line.startsWith("@@")) hunks.push(`${cur} ${line}`);
			else if (line.startsWith("+") && !line.startsWith("+++")) {
				const body = line.slice(1);
				if (EXPORT_RE.test(body) || PY_DEF_RE.test(body) || GO_DECL_RE.test(body))
					added.push(`${cur}: ${body.trim().slice(0, 120)}`);
			}
		}
		if (!this.#apiKey) return { tier: "full", reason: "no GEMINI_API_KEY" };
		if (hunks.length === 0) return { tier: "skip", reason: "empty diff" };
		let a: Answers;
		try {
			a = await this.decide("diff-triage", {
				stat: stat.slice(-4000),
				hunks: hunks.slice(0, 200),
				added_exports: added.slice(0, 100),
			});
		} catch (e: unknown) {
			if (this.#signal?.aborted) throw e;
			return { tier: "full", reason: `gemini decisions unavailable: ${errorMessage(e).slice(0, 160)}` };
		}
		const st = a.structure;
		if (typeof st?.score !== "number" || !Number.isFinite(st.score) || st.score < 0 || st.score > 2) {
			return { tier: "full", reason: "gemini decisions returned no structure score" };
		}
		const s = st.score;
		let tier: "skip" | "light" | "full" = s < Q._tiers.light_max ? "skip" : s < Q._tiers.full_min ? "light" : "full";
		if (val(a, "new_abstraction") >= 0.6 && tier !== "full") tier = "full";
		return {
			tier,
			structure: +s.toFixed(2),
			new_abstraction: +val(a, "new_abstraction").toFixed(2),
			touches_shared: +val(a, "touches_shared").toFixed(2),
		};
	}

	async screen(
		newCode: string,
		hits: readonly { file: string; start: number; end: number; text: string; p?: number; inPr?: boolean }[],
	): Promise<ScreenResult> {
		if (!this.#apiKey) {
			return {
				screened: false,
				reason: "no GEMINI_API_KEY: candidates require manual review",
				ranked: hits.slice(0, 3).map((h) => ({
					file: h.file,
					start: h.start,
					end: h.end,
					...(h.p !== undefined ? { p: h.p } : {}),
					...(h.inPr ? { inPr: true } : {}),
					tier: "review",
				})),
			};
		}
		if (hits.length === 0) return { screened: true, ranked: [] };
		let picked = [...hits];
		let pick: ScreenResult["pick"];
		try {
			if (hits.length > 3) {
				const cands = Object.fromEntries(hits.slice(0, PICK_MAX).map((h, i) => [`c${i}`, h]));
				const criteria = Object.fromEntries(
					Object.entries(cands).map(([id, h]) => [
						id,
						`${h.file}:${h.start}-${h.end} ${h.text.slice(0, 80).replace(/\n/g, " ")}`,
					]),
				);
				const bestQ = Q["pick-best"].best;
				if (!bestQ || typeof bestQ === "string") throw new Error("decision-questions.json missing pick-best.best");
				const a = await this.decide(
					"pick-best",
					{
						new_code: newCode,
						candidates: Object.fromEntries(Object.entries(cands).map(([id, h]) => [id, h.text.slice(0, 1200)])),
					},
					{ best: { type: "choice", instructions: bestQ.instructions, criteria } },
				);
				const probs = a.best?.probabilities ?? {};
				const order = Object.keys(cands).sort((x, y) => (probs[y] ?? 0) - (probs[x] ?? 0));
				picked = order.slice(0, 3).map((id) => must(cands[id], `unknown candidate ${id}`));
				pick = {
					any_match: +val(a, "any_match").toFixed(2),
					...(a.best?.choice ? { best: a.best.choice } : {}),
					probabilities: Object.fromEntries(Object.entries(probs).map(([k, v]) => [k, +v.toFixed(2)])),
				};
			}
			const ranked: ScreenedHit[] = await Promise.all(
				picked.slice(0, 3).map(async (h) => {
					const a = await this.decide("pair-screen", { new_code: newCode, existing_code: h.text.slice(0, 4000) });
					const w = Q._weights;
					const composite = +(
						w.relation * (val(a, "relation") / 2) +
						w.extractable * val(a, "extractable") +
						w.shared_knowledge * val(a, "shared_knowledge")
					).toFixed(3);
					const tier: ScreenedHit["tier"] =
						composite < Q._tiers.drop ? "drop" : composite >= Q._tiers.strong ? "strong" : "review";
					return {
						file: h.file,
						start: h.start,
						end: h.end,
						...(h.p !== undefined ? { p: h.p } : {}),
						...(h.inPr ? { inPr: true } : {}),
						relation: +val(a, "relation").toFixed(2),
						shared_knowledge: +val(a, "shared_knowledge").toFixed(2),
						extractable: +val(a, "extractable").toFixed(2),
						composite,
						tier,
						kind: val(a, "shared_knowledge") >= 0.5 ? "knowledge" : "logic",
						capped: false,
					};
				}),
			);
			ranked.sort((a, b) => (b.composite ?? 0) - (a.composite ?? 0));
			let seenReview = false;
			for (const r of ranked) {
				if (r.tier !== "review") continue;
				if (seenReview) {
					r.tier = "drop";
					r.capped = true;
				}
				seenReview = true;
			}
			return { screened: true, ...(pick ? { pick } : {}), ranked };
		} catch (e: unknown) {
			if (this.#signal?.aborted) throw e;
			return {
				screened: false,
				reason: `gemini decisions unavailable: ${errorMessage(e).slice(0, 160)}`,
				ranked: hits.slice(0, 3).map((h) => ({
					file: h.file,
					start: h.start,
					end: h.end,
					...(h.p !== undefined ? { p: h.p } : {}),
					...(h.inPr ? { inPr: true } : {}),
					tier: "review",
				})),
			};
		}
	}
}
