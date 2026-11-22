/**
 * Zero-dependency identifier-aware BM25 lexical search over Atlas feature pages and glossary entries.
 */
import type { FeaturePage, GlossaryEntry } from "./schema.ts";

/** Split prose and code identifiers (`camelCase`, `snake_case`, `kebab-case`, paths) into lowercase tokens. */
export function tokenize(text: string): string[] {
	const expanded = text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase();
	const raw = expanded.split(/[^a-z0-9]+/).filter(Boolean);
	const long = raw.filter((t) => t.length >= 2);
	return long.length > 0 ? long : raw;
}

type WeightedField = { readonly text: string; readonly weight: number };
type IndexedDoc<T> = { readonly item: T; readonly tf: Map<string, number>; readonly length: number };

const K1 = 1.2;
const B = 0.75;

function scoreBm25<T>(
	items: readonly T[],
	fieldsOf: (item: T) => readonly WeightedField[],
	query: string,
	limit: number,
): { item: T; score: number; matchedTerms: string[] }[] {
	const qTerms = [...new Set(tokenize(query))];
	if (qTerms.length === 0 || items.length === 0) return [];

	const docs: IndexedDoc<T>[] = [];
	const df = new Map<string, number>();
	let totalLen = 0;

	for (const item of items) {
		const tf = new Map<string, number>();
		let length = 0;
		for (const f of fieldsOf(item)) {
			const toks = tokenize(f.text);
			length += toks.length * f.weight;
			for (const tok of toks) {
				tf.set(tok, (tf.get(tok) ?? 0) + f.weight);
			}
		}
		for (const tok of tf.keys()) df.set(tok, (df.get(tok) ?? 0) + 1);
		totalLen += length;
		docs.push({ item, tf, length });
	}

	const N = docs.length;
	const avgdl = totalLen / Math.max(1, N);
	const scored: { item: T; score: number; matchedTerms: string[] }[] = [];

	for (const doc of docs) {
		let score = 0;
		const matched: string[] = [];
		for (const q of qTerms) {
			const termFreq = doc.tf.get(q) ?? 0;
			if (termFreq <= 0) continue;
			matched.push(q);
			const n = df.get(q) ?? 0;
			const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
			const denom = termFreq + K1 * (1 - B + B * (doc.length / Math.max(1, avgdl)));
			score += idf * ((termFreq * (K1 + 1)) / denom);
		}
		if (score > 0) scored.push({ item: doc.item, score, matchedTerms: matched });
	}

	return scored.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit));
}

function snippetForFeature(
	page: FeaturePage,
	matchedTerms: readonly string[],
	opts?: { readonly repoOnly?: string; readonly strictRepoOnly?: boolean },
): string {
	const restrictedMulti = Boolean(opts?.strictRepoOnly && Object.keys(page.repos).length > 1);
	const sliceNotes = opts?.repoOnly ? page.repos[opts.repoOnly]?.notes : undefined;
	const candidates = restrictedMulti
		? [sliceNotes ?? "", page.title].filter(Boolean)
		: [
				...page.pinned.map((p) => p.text),
				page.summary,
				...(sliceNotes ? [sliceNotes] : []),
				...page.body
					.split("\n")
					.map((l) => l.trim())
					.filter(Boolean),
			];
	for (const line of candidates) {
		const lower = line.toLowerCase();
		if (matchedTerms.some((t) => lower.includes(t))) {
			return line.length > 220 ? `${line.slice(0, 217)}…` : line;
		}
	}
	return restrictedMulti ? (sliceNotes ?? page.title) : page.summary;
}

export type FeatureSearchHit = {
	readonly page: FeaturePage;
	readonly score: number;
	readonly snippet: string;
};

export function searchFeatures(
	pages: readonly FeaturePage[],
	query: string,
	limit = 10,
	opts?: { readonly repoOnly?: string; readonly strictRepoOnly?: boolean },
): FeatureSearchHit[] {
	return scoreBm25(
		pages,
		(p) => {
			const slices = opts?.repoOnly
				? [p.repos[opts.repoOnly]].filter((s): s is NonNullable<typeof s> => s !== undefined)
				: Object.values(p.repos);
			const restrictedMulti = Boolean(opts?.strictRepoOnly && Object.keys(p.repos).length > 1);
			if (restrictedMulti) {
				return [
					{ text: p.slug, weight: 4.0 },
					{ text: p.title, weight: 3.5 },
					{ text: slices.flatMap((r) => r.symbols).join(" "), weight: 2.5 },
					{ text: slices.flatMap((r) => r.paths).join(" "), weight: 1.5 },
					{ text: slices.map((r) => r.notes ?? "").join(" "), weight: 1.0 },
				];
			}
			return [
				{ text: p.slug, weight: 4.0 },
				{ text: p.title, weight: 3.5 },
				{ text: [...p.tags, ...slices.flatMap((r) => r.symbols)].join(" "), weight: 2.5 },
				{ text: `${p.summary} ${p.pinned.map((n) => n.text).join(" ")}`, weight: 2.0 },
				{ text: slices.flatMap((r) => r.paths).join(" "), weight: 1.5 },
				{ text: `${p.body} ${slices.map((r) => r.notes ?? "").join(" ")}`, weight: 1.0 },
			];
		},
		query,
		limit,
	).map((r) => ({
		page: r.item,
		score: +r.score.toFixed(4),
		snippet: snippetForFeature(r.item, r.matchedTerms, opts),
	}));
}

export type GlossarySearchHit = {
	readonly entry: GlossaryEntry;
	readonly score: number;
};

export function searchGlossary(entries: readonly GlossaryEntry[], query: string, limit = 10): GlossarySearchHit[] {
	return scoreBm25(
		entries,
		(e) => [
			{ text: e.term, weight: 4.0 },
			{ text: e.aliases.join(" "), weight: 3.5 },
			{ text: e.meaning, weight: 2.0 },
			{ text: `${e.features.join(" ")} ${e.refs.map((r) => `${r.path} ${r.symbol ?? ""}`).join(" ")}`, weight: 1.5 },
		],
		query,
		limit,
	).map((r) => ({ entry: r.item, score: +r.score.toFixed(4) }));
}
