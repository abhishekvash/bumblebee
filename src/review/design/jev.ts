/**
 * M7b: TypeScript port of the jev.py pieces the design check calls at review time (triage-diff and screen), over
 * pi-ai's built-in `typesafe` classifier provider. Behaviour mirrors jev.py exactly:
 *   - triage: state {stat (last 4000 chars), hunks (≤200), added_exports (≤100)}; tier from `structure` vs
 *     `_tiers.light_max/full_min`; `new_abstraction ≥ 0.6` upgrades to full; no key → "full"; empty diff → "skip".
 *   - screen: >3 hits → one pick-best call over ≤PICK_MAX candidates (dynamic criteria from candidate ids), top 3 by
 *     probability; pair-screen each (≤4 parallel); composite = 0.4·relation/2 + 0.4·extractable + 0.2·shared_knowledge;
 *     tiers drop/strong from `_tiers`; only the best `review` per symbol is kept (others `capped`).
 * Questions/weights/tiers come from the vendored jev-questions.json (single source of truth for both versions).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { typesafeProvider } from "@earendil-works/pi-ai/providers/typesafe";
import { z } from "zod";
import { MODEL_DEFAULTS } from "../../config/constants.ts";
import { errorMessage, isTransientNetworkError } from "../../core/errors.ts";
import { must } from "../../core/must.ts";

export const JEV_PORT_VERSION = "1";

const QuestionDefSchema = z.object({
	type: z.string(),
	instructions: z.string(),
	criteria: z.unknown().optional(),
});
const QuestionSetSchema = z.record(z.string(), z.union([QuestionDefSchema, z.string()]));

const JevQuestionsSchema = z.object({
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

const Q = JevQuestionsSchema.parse(JSON.parse(readFileSync(join(import.meta.dirname, "jev-questions.json"), "utf8")));
const PICK_MAX = 15;
const EXPORT_RE =
	/^export\s+(?:default\s+)?(?:async\s+)?(function\*?|const|let|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const PY_DEF_RE = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/;

type Answers = Record<
	string,
	{ type: string; score?: number; probability?: number; choice?: string; probabilities?: Record<string, number> }
>;
export type JevLog = (rec: { set: string; answers?: Answers; error?: string }) => void;

/** jev-questions.json uses wire type `noul`; pi-ai's public type is `bool` with explicit true/false criteria. */
function questions(set: QuestionSetName): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [id, q] of Object.entries(Q[set])) {
		if (id.startsWith("_") || typeof q === "string") continue;
		if (q.type === "noul")
			out[id] = {
				type: "bool",
				instructions: q.instructions,
				criteria: { true: "Yes, this holds.", false: "No, this does not hold." },
			};
		else out[id] = { type: q.type, instructions: q.instructions, criteria: q.criteria };
	}
	return out;
}

/** jev.py `val`: bool → probability, score → score, else 0. */
const val = (a: Answers, id: string): number => {
	const x = a[id];
	if (!x) return 0;
	return x.type === "bool" ? (x.probability ?? 0) : x.type === "score" ? (x.score ?? 0) : 0;
};

export class Jev {
	readonly #models: MutableModels;
	readonly #log: JevLog;
	readonly #enabled: boolean;
	readonly #apiKey: string | undefined;
	readonly #modelName: string;
	/** `apiKey`: the resolved key (services().config.TYPESAFE_API_KEY covers TYPESAFE_API_KEY_FILE). */
	constructor(
		models: MutableModels,
		log: JevLog = () => undefined,
		apiKey?: string,
		modelName: string = MODEL_DEFAULTS.typesafeModel,
	) {
		this.#models = models;
		this.#log = log;
		this.#enabled = !!apiKey;
		this.#apiKey = apiKey || undefined;
		this.#modelName = modelName;
		if (this.#enabled && !models.getProvider("typesafe")) models.setProvider(typesafeProvider());
	}

	get enabled(): boolean {
		return this.#enabled;
	}

	async ask(
		set: QuestionSetName,
		state: Record<string, unknown>,
		override?: Record<string, unknown>,
	): Promise<Answers> {
		const model = this.#models.getModelOfType("classifier", "typesafe", this.#modelName);
		if (!model) throw new Error(`typesafe classifier model ${this.#modelName} not in catalog`);
		for (let attempt = 0; ; attempt++) {
			let r: Awaited<ReturnType<MutableModels["classify"]>>;
			try {
				r = await this.#models.classify(
					model,
					{
						state: state as never,
						questions: { ...questions(set), ...override } as never,
					},
					this.#apiKey ? { apiKey: this.#apiKey } : {},
				);
			} catch (e: unknown) {
				if (attempt < 2 && isTransientNetworkError(e)) {
					await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
					continue;
				}
				this.#log({ set, error: errorMessage(e) });
				throw e;
			}
			if (r.stopReason === "stop") {
				this.#log({ set, answers: r.answers });
				return r.answers;
			}
			if (attempt >= 2) {
				this.#log({ set, error: r.errorMessage ?? r.stopReason });
				throw new Error(`jev ${set} failed: ${r.errorMessage ?? r.stopReason}`);
			}
			await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
		}
	}

	/** Port of jev.py `cmd_triage_diff`, given the `git diff --stat` and `git diff -U0` texts. */
	async triage(
		stat: string,
		diffU0: string,
	): Promise<{ tier: "skip" | "light" | "full"; structure?: number; new_abstraction?: number; reason?: string }> {
		const hunks: string[] = [];
		const added: string[] = [];
		let cur = "";
		for (const line of diffU0.split("\n")) {
			if (line.startsWith("+++ ")) cur = line.startsWith("+++ b/") ? line.slice(6) : line.slice(4);
			else if (line.startsWith("@@")) hunks.push(`${cur} ${line}`);
			else if (line.startsWith("+") && !line.startsWith("+++")) {
				const body = line.slice(1);
				if (EXPORT_RE.test(body) || PY_DEF_RE.test(body)) added.push(`${cur}: ${body.trim().slice(0, 120)}`);
			}
		}
		if (!this.#enabled) return { tier: "full", reason: "no TYPESAFE_API_KEY" };
		if (hunks.length === 0) return { tier: "skip", reason: "empty diff" };
		let a: Answers;
		try {
			a = await this.ask("diff-triage", {
				stat: stat.slice(-4000),
				hunks: hunks.slice(0, 200),
				added_exports: added.slice(0, 100),
			});
		} catch (e) {
			return { tier: "full", reason: `jev unavailable: ${errorMessage(e)}` };
		}
		// a stop without a usable structure score must not skip review: take the conservative tier
		const st = a.structure;
		if (
			st?.type !== "score" ||
			typeof st.score !== "number" ||
			!Number.isFinite(st.score) ||
			st.score < 0 ||
			st.score > 2
		)
			return { tier: "full", reason: "jev returned no structure score" };
		const s = st.score;
		let tier: "skip" | "light" | "full" = s < Q._tiers.light_max ? "skip" : s < Q._tiers.full_min ? "light" : "full";
		if (val(a, "new_abstraction") >= 0.6 && tier !== "full") tier = "full";
		return { tier, structure: +s.toFixed(2), new_abstraction: +val(a, "new_abstraction").toFixed(2) };
	}

	/** Port of jev.py `screen`. `hits` carry text; `newCode` is the new symbol's source. */
	async screen(
		newCode: string,
		hits: readonly { file: string; start: number; end: number; text: string; p?: number }[],
	) {
		if (!this.#enabled)
			return {
				screened: false,
				reason: "No API key: candidates require manual review",
				ranked: hits.slice(0, 3).map((h) => ({ ...h, tier: "review" as const })),
			};
		if (hits.length === 0) return { screened: true, ranked: [] };
		let picked = [...hits];
		let pick: { any_match: number; best?: string; probabilities: Record<string, number> } | undefined;
		if (hits.length > 3) {
			const cands = Object.fromEntries(hits.slice(0, PICK_MAX).map((h, i) => [`c${i}`, h]));
			const criteria = Object.fromEntries(
				Object.entries(cands).map(([id, h]) => [
					id,
					`${h.file}:${h.start}-${h.end} ${h.text.slice(0, 80).replace(/\n/g, " ")}`,
				]),
			);
			const bestQuestion = Q["pick-best"].best;
			if (!bestQuestion || typeof bestQuestion === "string")
				throw new Error("jev-questions.json missing pick-best.best");
			const a = await this.ask(
				"pick-best",
				{
					new_code: newCode,
					candidates: Object.fromEntries(Object.entries(cands).map(([id, h]) => [id, h.text.slice(0, 1200)])),
				},
				{
					best: {
						type: "choice",
						instructions: bestQuestion.instructions,
						criteria,
					},
				},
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
		const ranked = await Promise.all(
			picked.slice(0, 3).map(async (h) => {
				const a = await this.ask("pair-screen", { new_code: newCode, existing_code: h.text.slice(0, 4000) });
				const w = Q._weights;
				const composite = +(
					w.relation * (val(a, "relation") / 2) +
					w.extractable * val(a, "extractable") +
					w.shared_knowledge * val(a, "shared_knowledge")
				).toFixed(3);
				const tier = composite < Q._tiers.drop ? "drop" : composite >= Q._tiers.strong ? "strong" : "review";
				return {
					file: h.file,
					start: h.start,
					end: h.end,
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
		ranked.sort((a, b) => b.composite - a.composite);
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
	}
}
