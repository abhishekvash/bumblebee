/**
 * Shared Atlas read/query API for MCP, `@bumblebee atlas`, CLI, and future Phase 2 PR review consumers.
 * Enforces opted-out repo filtering and single-repo comment isolation.
 */
import { type ImportGraph, loadDefaultGraph, whoUses } from "../index/imports.ts";
import {
	type FeatureKind,
	type FeaturePage,
	type GlossaryEntry,
	matchesAnyAtlasPath,
	normalizeAtlasPath,
	type RepoSlice,
	type SourcePr,
} from "./schema.ts";
import { searchFeatures, searchGlossary } from "./search.ts";
import type { AtlasStore } from "./store.ts";

export type FeatureSummary = {
	readonly slug: string;
	readonly title: string;
	readonly summary: string;
	readonly kind: FeatureKind;
	readonly tags: string[];
	readonly repos: string[];
	readonly stale: boolean;
	readonly revision: number;
	readonly updatedAt: string;
};

export type FeatureDetail = {
	readonly page: FeaturePage;
	readonly usedBy: string[];
	readonly stale: boolean;
};

export type RepoCommentFeatureView = {
	readonly slug: string;
	readonly title: string;
	readonly summary?: string;
	readonly multiRepo: boolean;
	readonly kind: FeatureKind;
	readonly tags: string[];
	readonly pinned: FeaturePage["pinned"];
	readonly slice: RepoSlice;
	readonly sourcePRs: SourcePr[];
	readonly stale: boolean;
	readonly revision: number;
};

export type RepoCommentSummaryItem = {
	readonly slug: string;
	readonly title: string;
	readonly summary?: string;
	readonly multiRepo: boolean;
	readonly stale: boolean;
};

export type BlastRadiusResult = {
	readonly repo: string;
	readonly graphSha?: string;
	readonly graphAvailable: boolean;
	readonly note: string;
	readonly affectedFeatures: {
		readonly slug: string;
		readonly title: string;
		readonly files: { readonly file: string; readonly via: string; readonly hops: number }[];
	}[];
	readonly unmappedDependents: { readonly file: string; readonly via: string; readonly hops: number }[];
	readonly crossRepoLinks: { readonly slug: string; readonly title: string; readonly otherRepos: string[] }[];
};

export type PathsContextResult = {
	readonly repo: string;
	readonly paths: string[];
	readonly matches: {
		readonly page: FeaturePage;
		readonly slice: RepoSlice;
		readonly matchedPaths: string[];
		readonly otherRepos: Record<string, RepoSlice>;
		readonly usedBy: string[];
	}[];
	readonly blastRadius: BlastRadiusResult;
	readonly glossary: GlossaryEntry[];
	readonly markdown: string;
};

const REFERENCE_NOTE = "Atlas reference background (may lag recent commits; verify against live repository code).";
const BLAST_NOTE =
	"Approximate static import graph only (TS/JS, Python, Go); misses HTTP/RPC, events, DI, and dynamic dispatch.";

export class AtlasQueryService {
	readonly #store: AtlasStore;
	readonly #atlasDir: string;
	readonly #isRepoOptedOut: ((repo: string) => Promise<boolean>) | undefined;
	readonly #graphCache = new Map<string, { mtimeMs: number; graph: ImportGraph }>();

	constructor(
		store: AtlasStore,
		opts: { readonly atlasDir: string; readonly isRepoOptedOut?: (repo: string) => Promise<boolean> },
	) {
		this.#store = store;
		this.#atlasDir = opts.atlasDir;
		this.#isRepoOptedOut = opts.isRepoOptedOut;
	}

	async #optChecker(): Promise<(repo: string) => Promise<boolean>> {
		const memo = new Map<string, boolean>();
		return async (repo: string) => {
			const cached = memo.get(repo);
			if (cached !== undefined) return cached;
			const out = this.#isRepoOptedOut ? await this.#isRepoOptedOut(repo).catch(() => false) : false;
			memo.set(repo, out);
			return out;
		};
	}

	async #visibleFeatures(): Promise<FeaturePage[]> {
		const [all, optedOut] = await Promise.all([this.#store.listFeatures(), this.#optChecker()]);
		const visible: FeaturePage[] = [];
		for (const f of all) {
			const origRepos = Object.keys(f.repos);
			if (origRepos.length === 0) {
				visible.push(f);
				continue;
			}
			const repos: Record<string, RepoSlice> = {};
			for (const [r, slice] of Object.entries(f.repos)) {
				if (!(await optedOut(r))) repos[r] = slice;
			}
			if (Object.keys(repos).length === 0) continue;
			const visiblePrs = [];
			for (const pr of f.sourcePRs) {
				if (!(await optedOut(pr.repo))) visiblePrs.push(pr);
			}
			visible.push({ ...f, repos, sourcePRs: visiblePrs });
		}
		return visible;
	}

	async #visibleGlossary(visibleFeatures: readonly FeaturePage[]): Promise<GlossaryEntry[]> {
		const [all, optedOut] = await Promise.all([this.#store.getGlossary(), this.#optChecker()]);
		const visibleSlugs = new Set(visibleFeatures.map((f) => f.slug));
		const out: GlossaryEntry[] = [];
		for (const e of all) {
			const refs = [];
			for (const r of e.refs) {
				if (!(await optedOut(r.repo))) refs.push(r);
			}
			const features = e.features.filter((s) => visibleSlugs.has(s));
			if (e.refs.length > 0 && refs.length === 0 && features.length === 0) continue;
			out.push({ ...e, refs, features });
		}
		return out;
	}

	async #graphForRepo(repo: string): Promise<ImportGraph | undefined> {
		const loaded = await loadDefaultGraph(repo, this.#atlasDir);
		if (!loaded) return undefined;
		const cached = this.#graphCache.get(repo);
		if (cached && cached.mtimeMs === loaded.mtimeMs) return cached.graph;
		this.#graphCache.set(repo, loaded);
		return loaded.graph;
	}

	static isFeatureStale(f: FeaturePage): boolean {
		return Object.values(f.repos).some((s) => s.stale);
	}

	async list(filter?: {
		readonly repo?: string;
		readonly kind?: FeatureKind;
		readonly tag?: string;
		readonly staleOnly?: boolean;
	}): Promise<FeatureSummary[]> {
		const visible = await this.#visibleFeatures();
		return visible
			.filter((f) => {
				if (filter?.repo && !Object.hasOwn(f.repos, filter.repo)) return false;
				if (filter?.kind && f.kind !== filter.kind) return false;
				if (filter?.tag && !f.tags.includes(filter.tag)) return false;
				if (filter?.staleOnly && !AtlasQueryService.isFeatureStale(f)) return false;
				return true;
			})
			.map((f) => ({
				slug: f.slug,
				title: f.title,
				summary: f.summary,
				kind: f.kind,
				tags: f.tags,
				repos: Object.keys(f.repos).sort(),
				stale: AtlasQueryService.isFeatureStale(f),
				revision: f.revision,
				updatedAt: f.updatedAt,
			}));
	}

	async get(slug: string): Promise<FeatureDetail | undefined> {
		const visible = await this.#visibleFeatures();
		const page = visible.find((f) => f.slug === slug);
		if (!page) return undefined;
		const usedBy = visible
			.filter((other) => other.slug !== slug && other.dependsOn.includes(slug))
			.map((other) => other.slug)
			.sort();
		return {
			page,
			usedBy,
			stale: AtlasQueryService.isFeatureStale(page),
		};
	}

	async listForRepoComment(repo: string): Promise<RepoCommentSummaryItem[]> {
		const optedOut = await (await this.#optChecker())(repo);
		if (optedOut) return [];
		const all = await this.#store.listFeatures();
		const out: RepoCommentSummaryItem[] = [];
		for (const f of all) {
			const slice = f.repos[repo];
			if (!slice) continue;
			const multiRepo = Object.keys(f.repos).length > 1;
			out.push({
				slug: f.slug,
				title: f.title,
				...(multiRepo ? {} : { summary: f.summary }),
				multiRepo,
				stale: slice.stale,
			});
		}
		return out;
	}

	/**
	 * Strict single-repo view for GitHub PR comments (`@bumblebee atlas`).
	 * Never leaks participating repo names, paths, symbols, dependsOn, PRs, or multi-repo shared text from other repositories.
	 */
	async getForRepoComment(slug: string, repo: string): Promise<RepoCommentFeatureView | undefined> {
		const optedOut = await (await this.#optChecker())(repo);
		if (optedOut) return undefined;
		const page = await this.#store.getFeature(slug);
		const slice = page?.repos[repo];
		if (!page || !slice) return undefined;
		const multiRepo = Object.keys(page.repos).length > 1;
		return {
			slug: page.slug,
			title: page.title,
			...(multiRepo ? {} : { summary: page.summary }),
			multiRepo,
			kind: page.kind,
			tags: multiRepo ? [] : page.tags,
			pinned: multiRepo ? [] : page.pinned,
			slice,
			sourcePRs: page.sourcePRs.filter((pr) => pr.repo === repo),
			stale: slice.stale,
			revision: page.revision,
		};
	}

	async search(
		query: string,
		opts?: {
			readonly repo?: string;
			readonly kind?: FeatureKind;
			readonly limit?: number;
			readonly strictRepoOnly?: boolean;
		},
	): Promise<{
		readonly features: {
			readonly slug: string;
			readonly title: string;
			readonly summary: string;
			readonly kind: FeatureKind;
			readonly repos: string[];
			readonly stale: boolean;
			readonly score: number;
			readonly snippet: string;
		}[];
		readonly glossary: {
			readonly term: string;
			readonly meaning: string;
			readonly features: string[];
			readonly score: number;
		}[];
	}> {
		const limit = opts?.limit ?? 10;
		const visible = await this.#visibleFeatures();
		const filteredFeatures = visible.filter((f) => {
			if (opts?.repo && !Object.hasOwn(f.repos, opts.repo)) return false;
			if (opts?.kind && f.kind !== opts.kind) return false;
			return true;
		});
		const visibleTerms = await this.#visibleGlossary(visible);
		const strictRepo = opts?.strictRepoOnly ? opts.repo : undefined;
		const filteredGlossary = opts?.repo
			? visibleTerms.filter((g) =>
					strictRepo
						? g.refs.some((r) => r.repo === strictRepo)
						: g.refs.some((r) => r.repo === opts.repo) ||
							g.features.some((slug) => filteredFeatures.some((f) => f.slug === slug)),
				)
			: visibleTerms;

		const featureHits = searchFeatures(filteredFeatures, query, limit, {
			...(opts?.repo ? { repoOnly: opts.repo } : {}),
			...(opts?.strictRepoOnly ? { strictRepoOnly: true } : {}),
		}).map((h) => {
			const restrictedMulti = Boolean(strictRepo && Object.keys(h.page.repos).length > 1);
			return {
				slug: h.page.slug,
				title: h.page.title,
				summary: restrictedMulti ? "" : h.page.summary,
				kind: h.page.kind,
				repos: strictRepo ? [strictRepo] : Object.keys(h.page.repos).sort(),
				stale: strictRepo ? Boolean(h.page.repos[strictRepo]?.stale) : AtlasQueryService.isFeatureStale(h.page),
				score: h.score,
				snippet: h.snippet,
			};
		});
		const glossaryHits = searchGlossary(filteredGlossary, query, Math.min(limit, 8)).map((h) => ({
			term: h.entry.term,
			meaning: h.entry.meaning,
			features: h.entry.features,
			score: h.score,
		}));
		return { features: featureHits, glossary: glossaryHits };
	}

	async blastRadius(repo: string, rawPaths: readonly string[], depth = 2): Promise<BlastRadiusResult> {
		const paths = safeNormalizeAll(rawPaths);
		const optedOut = await (await this.#optChecker())(repo);
		if (optedOut) {
			return {
				repo,
				graphAvailable: false,
				note: `Repository "${repo}" has opted out of Atlas.`,
				affectedFeatures: [],
				unmappedDependents: [],
				crossRepoLinks: [],
			};
		}
		const visible = await this.#visibleFeatures();
		const crossRepoLinks: { slug: string; title: string; otherRepos: string[] }[] = [];
		for (const f of visible) {
			const slice = f.repos[repo];
			if (!slice) continue;
			if (paths.some((p) => matchesAnyAtlasPath(p, slice.paths))) {
				const others = Object.keys(f.repos)
					.filter((r) => r !== repo)
					.sort();
				if (others.length > 0) crossRepoLinks.push({ slug: f.slug, title: f.title, otherRepos: others });
			}
		}

		const graph = await this.#graphForRepo(repo);
		if (!graph) {
			return {
				repo,
				graphAvailable: false,
				note: `${BLAST_NOTE} (No cached default-branch import graph for ${repo} yet.)`,
				affectedFeatures: [],
				unmappedDependents: [],
				crossRepoLinks,
			};
		}

		const users = whoUses(graph, paths, Math.max(1, Math.min(4, depth)));
		const byFeature = new Map<
			string,
			{ slug: string; title: string; files: { file: string; via: string; hops: number }[] }
		>();
		const unmappedDependents: { file: string; via: string; hops: number }[] = [];

		for (const u of users) {
			let mapped = false;
			for (const f of visible) {
				const slice = f.repos[repo];
				if (!slice) continue;
				if (matchesAnyAtlasPath(u.file, slice.paths)) {
					mapped = true;
					const cur = byFeature.get(f.slug) ?? { slug: f.slug, title: f.title, files: [] };
					cur.files.push(u);
					byFeature.set(f.slug, cur);
				}
			}
			if (!mapped) unmappedDependents.push(u);
		}

		return {
			repo,
			graphSha: graph.sha,
			graphAvailable: true,
			note: BLAST_NOTE,
			affectedFeatures: [...byFeature.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
			unmappedDependents,
			crossRepoLinks,
		};
	}

	async forPaths(repo: string, rawPaths: readonly string[]): Promise<PathsContextResult> {
		const paths = safeNormalizeAll(rawPaths);
		const optedOut = await (await this.#optChecker())(repo);
		if (optedOut) {
			return {
				repo,
				paths,
				matches: [],
				blastRadius: await this.blastRadius(repo, paths),
				glossary: [],
				markdown: `Repository "${repo}" has opted out of Atlas.`,
			};
		}
		const visible = await this.#visibleFeatures();
		const matches: PathsContextResult["matches"][number][] = [];
		const matchedSlugs = new Set<string>();

		for (const f of visible) {
			const slice = f.repos[repo];
			if (!slice) continue;
			const matchedPaths = paths.filter((p) => matchesAnyAtlasPath(p, slice.paths));
			if (matchedPaths.length === 0) continue;
			matchedSlugs.add(f.slug);
			const otherRepos: Record<string, RepoSlice> = {};
			for (const [r, s] of Object.entries(f.repos)) {
				if (r !== repo) otherRepos[r] = s;
			}
			const usedBy = visible
				.filter((o) => o.slug !== f.slug && o.dependsOn.includes(f.slug))
				.map((o) => o.slug)
				.sort();
			matches.push({ page: f, slice, matchedPaths, otherRepos, usedBy });
		}

		const blast = await this.blastRadius(repo, paths, 2);
		for (const af of blast.affectedFeatures) matchedSlugs.add(af.slug);
		const allGlossary = await this.#visibleGlossary(visible);
		const glossary = allGlossary.filter(
			(g) =>
				g.features.some((s) => matchedSlugs.has(s)) ||
				g.refs.some((r) => r.repo === repo && paths.some((p) => matchesAnyAtlasPath(p, [r.path]))),
		);

		const markdown = renderForPathsMarkdown({ repo, paths, matches, blast, glossary });
		return { repo, paths, matches, blastRadius: blast, glossary, markdown };
	}

	async glossary(opts?: {
		readonly query?: string;
		readonly repo?: string;
		readonly feature?: string;
		readonly limit?: number;
	}): Promise<GlossaryEntry[]> {
		const visible = await this.#visibleFeatures();
		let entries = await this.#visibleGlossary(visible);
		const repo = opts?.repo;
		if (repo) {
			const repoSlugs = new Set(visible.filter((f) => Object.hasOwn(f.repos, repo)).map((f) => f.slug));
			entries = entries.filter((e) => e.refs.some((r) => r.repo === repo) || e.features.some((s) => repoSlugs.has(s)));
		}
		const feature = opts?.feature;
		if (feature) {
			entries = entries.filter((e) => e.features.includes(feature));
		}
		if (opts?.query?.trim()) {
			return searchGlossary(entries, opts.query, opts.limit ?? 20).map((h) => h.entry);
		}
		return entries.slice(0, opts?.limit ?? 50);
	}
}

function safeNormalizeAll(rawPaths: readonly string[]): string[] {
	const out: string[] = [];
	for (const p of rawPaths) {
		try {
			out.push(normalizeAtlasPath(p));
		} catch {
			/* ignore invalid paths in query filters */
		}
	}
	return [...new Set(out)];
}

function renderForPathsMarkdown(a: {
	repo: string;
	paths: readonly string[];
	matches: PathsContextResult["matches"];
	blast: BlastRadiusResult;
	glossary: readonly GlossaryEntry[];
}): string {
	const lines: string[] = [`> _${REFERENCE_NOTE}_`, ""];
	if (a.matches.length === 0 && a.blast.affectedFeatures.length === 0 && a.blast.unmappedDependents.length === 0) {
		lines.push(`No Atlas features matched ${a.paths.length} path(s) in \`${a.repo}\`.`);
		return lines.join("\n");
	}
	for (const m of a.matches) {
		const staleTag = m.slice.stale ? " [STALE]" : "";
		lines.push(`### ${m.page.title} (\`${m.page.slug}\`, rev ${m.page.revision})${staleTag}`);
		lines.push(m.page.summary);
		if (m.page.pinned.length > 0) {
			lines.push("**Pinned notes:**");
			for (const p of m.page.pinned) lines.push(`- [${p.id}] ${p.text} _(${p.author})_`);
		}
		if (m.slice.notes) lines.push(`**${a.repo} notes:** ${m.slice.notes}`);
		if (m.slice.symbols.length) lines.push(`**Key symbols:** ${m.slice.symbols.join(", ")}`);
		const otherNames = Object.keys(m.otherRepos).sort();
		if (otherNames.length) {
			lines.push("**Cross-repo slices:**");
			for (const r of otherNames) {
				const s = m.otherRepos[r];
				if (s) lines.push(`- \`${r}\`: ${s.paths.slice(0, 6).join(", ")}`);
			}
		}
		if (m.page.dependsOn.length) lines.push(`**Depends on:** ${m.page.dependsOn.join(", ")}`);
		if (m.usedBy.length) lines.push(`**Used by:** ${m.usedBy.join(", ")}`);
		lines.push("");
	}
	if (a.blast.affectedFeatures.length > 0 || a.blast.unmappedDependents.length > 0) {
		lines.push(`### Blast Radius (${a.blast.note})`);
		for (const af of a.blast.affectedFeatures) {
			lines.push(
				`- **${af.title}** (\`${af.slug}\`): ${af.files
					.slice(0, 5)
					.map((f) => `\`${f.file}\` (${f.hops}h)`)
					.join(", ")}`,
			);
		}
		if (a.blast.unmappedDependents.length > 0) {
			lines.push(
				`- Unmapped dependents: ${a.blast.unmappedDependents
					.slice(0, 8)
					.map((f) => `\`${f.file}\` (${f.hops}h)`)
					.join(", ")}`,
			);
		}
		lines.push("");
	}
	if (a.glossary.length > 0) {
		lines.push("### Related Glossary Terms");
		for (const g of a.glossary.slice(0, 10)) lines.push(`- **${g.term}**: ${g.meaning}`);
	}
	return lines.join("\n").trim();
}
