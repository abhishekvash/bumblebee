/**
 * Atlas schema, path normalization/matching, Markdown/YAML serialization, secret redaction, and bundle validation.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { globToRegExp } from "../config/repo-config.ts";
import { errorMessage, isRecord } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const REPO_NAME_RE = /^[^/\s]+\/[^/\s]+$/;

export const SlugSchema = z.string().regex(SLUG_RE, "slug must be 1-64 lowercase alphanumeric or hyphen characters");
export const RepoNameSchema = z.string().regex(REPO_NAME_RE, "expected owner/repo");
export const FeatureKindSchema = z.enum(["product", "subsystem"]);
export type FeatureKind = z.infer<typeof FeatureKindSchema>;

export const LockedFieldSchema = z.enum(["title", "summary", "body"]);
export type LockedField = z.infer<typeof LockedFieldSchema>;

/** Normalize and validate an Atlas repo-relative path, directory prefix (`dir/`), or glob. */
export function normalizeAtlasPath(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/^(?:\.\/|\/)+/, "")
		.replace(/\/{2,}/g, "/");
	if (!cleaned || cleaned.includes("\\") || cleaned.includes("\0")) {
		throw new Error(`invalid atlas path: ${raw}`);
	}
	const withoutTrailing = cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned;
	const segments = withoutTrailing.split("/");
	if (segments.some((s) => !s || s === "." || s === "..")) {
		throw new Error(`invalid atlas path segment: ${raw}`);
	}
	return cleaned;
}

export const AtlasPathSchema = z
	.string()
	.min(1)
	.max(300)
	.transform((v, ctx) => {
		try {
			return normalizeAtlasPath(v);
		} catch (e: unknown) {
			ctx.addIssue({ code: "custom", message: errorMessage(e) });
			return z.NEVER;
		}
	});

/**
 * Match a concrete repo-relative file path against an Atlas slice pattern:
 *   - exact file path (`src/billing/refund.ts`)
 *   - directory prefix ending with `/` (`src/billing/`)
 *   - glob (`src/billing/**`) via `globToRegExp`
 */
export function matchesAtlasPath(filePath: string, pattern: string): boolean {
	let p: string;
	try {
		p = normalizeAtlasPath(filePath);
	} catch {
		return false;
	}
	if (p === pattern) return true;
	if (pattern.endsWith("/")) return p.startsWith(pattern);
	return globToRegExp(pattern).test(p);
}

export function matchesAnyAtlasPath(filePath: string, patterns: readonly string[]): boolean {
	return patterns.some((pat) => matchesAtlasPath(filePath, pat));
}

export const RepoSliceSchema = z.object({
	paths: z.array(AtlasPathSchema).max(100).default([]),
	symbols: z.array(z.string().trim().min(1).max(200)).max(60).default([]),
	notes: z.string().max(6000).optional(),
	notesLocked: z.boolean().default(false),
	verifiedSha: z.string().trim().min(1).max(80).optional(),
	lastAppliedSha: z.string().trim().min(1).max(80).optional(),
	touchesSinceVerified: z.number().int().min(0).default(0),
	stale: z.boolean().default(false),
});

export type RepoSlice = {
	readonly paths: string[];
	readonly symbols: string[];
	readonly notes?: string;
	readonly notesLocked?: boolean;
	readonly verifiedSha?: string;
	readonly lastAppliedSha?: string;
	readonly touchesSinceVerified: number;
	readonly stale: boolean;
};

export function toRepoSlice(raw: z.infer<typeof RepoSliceSchema>): RepoSlice {
	return {
		paths: [...new Set(raw.paths)],
		symbols: [...new Set(raw.symbols)],
		...(raw.notes !== undefined && raw.notes.trim() !== "" ? { notes: raw.notes } : {}),
		...(raw.notesLocked ? { notesLocked: true } : {}),
		...(raw.verifiedSha !== undefined ? { verifiedSha: raw.verifiedSha } : {}),
		...(raw.lastAppliedSha !== undefined ? { lastAppliedSha: raw.lastAppliedSha } : {}),
		touchesSinceVerified: raw.touchesSinceVerified,
		stale: raw.stale,
	};
}

export const PinnedNoteSchema = z.object({
	id: z.string().min(1).max(64),
	text: z.string().trim().min(1).max(1000),
	author: z.string().trim().min(1).max(120),
	createdAt: z.string().min(1).max(64),
});

export type PinnedNote = {
	readonly id: string;
	readonly text: string;
	readonly author: string;
	readonly createdAt: string;
};

export const SourcePrSchema = z.object({
	repo: RepoNameSchema,
	pr: z.number().int().min(1),
	sha: z.string().min(1).max(80),
	title: z.string().trim().min(1).max(200),
	summary: z.string().trim().max(400).optional(),
	mergedAt: z.string().min(1).max(64),
});

export type SourcePr = {
	readonly repo: string;
	readonly pr: number;
	readonly sha: string;
	readonly title: string;
	readonly summary?: string;
	readonly mergedAt: string;
};

export function toSourcePr(raw: z.infer<typeof SourcePrSchema>): SourcePr {
	return {
		repo: raw.repo,
		pr: raw.pr,
		sha: raw.sha,
		title: raw.title,
		...(raw.summary !== undefined && raw.summary !== "" ? { summary: raw.summary } : {}),
		mergedAt: raw.mergedAt,
	};
}

const ReposRecordSchema = z.record(RepoNameSchema, RepoSliceSchema);

export const FeatureFrontmatterSchema = z.object({
	slug: SlugSchema,
	title: z.string().trim().min(1).max(120),
	summary: z.string().trim().min(1).max(400),
	kind: FeatureKindSchema.default("product"),
	tags: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
	dependsOn: z.array(SlugSchema).max(30).default([]),
	revision: z.number().int().min(1).default(1),
	lockedFields: z.array(LockedFieldSchema).default([]),
	repos: ReposRecordSchema.default({}),
	pinned: z.array(PinnedNoteSchema).max(50).default([]),
	sourcePRs: z.array(SourcePrSchema).max(40).default([]),
	updatedAt: z.string().max(64).default(""),
});

export const FeaturePageSchema = FeatureFrontmatterSchema.extend({
	body: z.string().max(12_000).default(""),
});

export type FeaturePage = {
	readonly slug: string;
	readonly title: string;
	readonly summary: string;
	readonly kind: FeatureKind;
	readonly tags: string[];
	readonly dependsOn: string[];
	readonly revision: number;
	readonly lockedFields: LockedField[];
	readonly repos: Record<string, RepoSlice>;
	readonly pinned: PinnedNote[];
	readonly sourcePRs: SourcePr[];
	readonly updatedAt: string;
	readonly body: string;
};

export function toFeaturePage(raw: z.infer<typeof FeaturePageSchema>): FeaturePage {
	const repos: Record<string, RepoSlice> = {};
	for (const [repo, slice] of Object.entries(raw.repos)) {
		repos[repo] = toRepoSlice(slice);
	}
	return {
		slug: raw.slug,
		title: raw.title,
		summary: raw.summary,
		kind: raw.kind,
		tags: [...new Set(raw.tags)],
		dependsOn: [...new Set(raw.dependsOn)].filter((s) => s !== raw.slug),
		revision: raw.revision,
		lockedFields: [...new Set(raw.lockedFields)],
		repos,
		pinned: raw.pinned.map((p) => ({ id: p.id, text: p.text, author: p.author, createdAt: p.createdAt })),
		sourcePRs: raw.sourcePRs.map(toSourcePr),
		updatedAt: raw.updatedAt,
		body: raw.body.trim(),
	};
}

export const GlossaryRefSchema = z.object({
	repo: RepoNameSchema,
	path: AtlasPathSchema,
	symbol: z.string().trim().min(1).max(200).optional(),
});

export type GlossaryRef = {
	readonly repo: string;
	readonly path: string;
	readonly symbol?: string;
};

export const GlossaryEntrySchema = z.object({
	term: z.string().trim().min(1).max(120),
	aliases: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
	meaning: z.string().trim().min(1).max(1000),
	features: z.array(SlugSchema).max(20).default([]),
	refs: z.array(GlossaryRefSchema).max(20).default([]),
	pinned: z.boolean().default(false),
	updatedAt: z.string().max(64).default(""),
});

export type GlossaryEntry = {
	readonly term: string;
	readonly aliases: string[];
	readonly meaning: string;
	readonly features: string[];
	readonly refs: GlossaryRef[];
	readonly pinned: boolean;
	readonly updatedAt: string;
};

export function toGlossaryRef(r: z.infer<typeof GlossaryRefSchema>): GlossaryRef {
	return {
		repo: r.repo,
		path: r.path,
		...(r.symbol !== undefined ? { symbol: r.symbol } : {}),
	};
}

export function toGlossaryEntry(raw: z.infer<typeof GlossaryEntrySchema>): GlossaryEntry {
	return {
		term: raw.term,
		aliases: [...new Set(raw.aliases)],
		meaning: raw.meaning,
		features: [...new Set(raw.features)],
		refs: raw.refs.map(toGlossaryRef),
		pinned: raw.pinned,
		updatedAt: raw.updatedAt,
	};
}

export const AtlasSuggestionSchema = z.object({
	id: z.string().min(1).max(64),
	repo: RepoNameSchema,
	suggestedSlug: SlugSchema,
	title: z.string().trim().min(1).max(120),
	summary: z.string().trim().min(1).max(400),
	paths: z.array(AtlasPathSchema).max(50),
	reason: z.string().trim().min(1).max(600),
	sha: z.string().min(1).max(80),
	createdAt: z.string().min(1).max(64),
});

export type AtlasSuggestion = z.infer<typeof AtlasSuggestionSchema>;

export const JournalSourceSchema = z.enum(["editor", "mcp", "sync", "revert"]);
export type JournalSource = z.infer<typeof JournalSourceSchema>;

export const JournalEntrySchema = z.object({
	id: z.string().min(1).max(64),
	at: z.string().min(1).max(64),
	actor: z.string().min(1).max(120),
	source: JournalSourceSchema,
	action: z.string().min(1).max(64),
	target: z.string().min(1).max(200),
	before: z.unknown(),
	after: z.unknown(),
});

export type JournalEntry = z.infer<typeof JournalEntrySchema>;

export const AtlasBundleSchema = z.object({
	version: z.literal(1),
	features: z.array(FeaturePageSchema),
	glossary: z.array(GlossaryEntrySchema).default([]),
});

export type AtlasBundle = {
	readonly version: 1;
	readonly features: FeaturePage[];
	readonly glossary: GlossaryEntry[];
};

export function toAtlasBundle(raw: z.infer<typeof AtlasBundleSchema>): AtlasBundle {
	return {
		version: 1,
		features: raw.features.map(toFeaturePage),
		glossary: raw.glossary.map(toGlossaryEntry),
	};
}

/** Redact secrets from every textual field of a FeaturePage before persisting. */
export function redactFeaturePage(page: FeaturePage): FeaturePage {
	const repos: Record<string, RepoSlice> = {};
	for (const [repo, s] of Object.entries(page.repos)) {
		repos[repo] = {
			paths: [...s.paths],
			symbols: s.symbols.map(redactSecrets),
			...(s.notes !== undefined ? { notes: redactSecrets(s.notes) } : {}),
			...(s.notesLocked ? { notesLocked: true } : {}),
			...(s.verifiedSha !== undefined ? { verifiedSha: s.verifiedSha } : {}),
			...(s.lastAppliedSha !== undefined ? { lastAppliedSha: s.lastAppliedSha } : {}),
			touchesSinceVerified: s.touchesSinceVerified,
			stale: s.stale,
		};
	}
	return {
		slug: page.slug,
		title: redactSecrets(page.title),
		summary: redactSecrets(page.summary),
		kind: page.kind,
		tags: page.tags.map(redactSecrets),
		dependsOn: [...page.dependsOn],
		revision: page.revision,
		lockedFields: [...page.lockedFields],
		repos,
		pinned: page.pinned.map((p) => ({
			id: p.id,
			text: redactSecrets(p.text),
			author: redactSecrets(p.author),
			createdAt: p.createdAt,
		})),
		sourcePRs: page.sourcePRs.map((pr) => ({
			repo: pr.repo,
			pr: pr.pr,
			sha: pr.sha,
			title: redactSecrets(pr.title),
			...(pr.summary !== undefined ? { summary: redactSecrets(pr.summary) } : {}),
			mergedAt: pr.mergedAt,
		})),
		updatedAt: page.updatedAt,
		body: redactSecrets(page.body),
	};
}

/** Redact secrets from a GlossaryEntry before persisting. */
export function redactGlossaryEntry(entry: GlossaryEntry): GlossaryEntry {
	return {
		term: redactSecrets(entry.term),
		aliases: entry.aliases.map(redactSecrets),
		meaning: redactSecrets(entry.meaning),
		features: [...entry.features],
		refs: entry.refs.map((r) => ({
			repo: r.repo,
			path: r.path,
			...(r.symbol !== undefined ? { symbol: redactSecrets(r.symbol) } : {}),
		})),
		pinned: entry.pinned,
		updatedAt: entry.updatedAt,
	};
}

export function parseFeatureMarkdownWithMeta(raw: string): {
	page: FeaturePage;
	hasExplicitRevision: boolean;
} {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
	if (!m || m[1] === undefined || m[2] === undefined) {
		throw new Error("feature markdown missing YAML frontmatter (--- ... ---)");
	}
	const front: unknown = parseYaml(m[1]) as unknown;
	if (!isRecord(front)) throw new Error("feature frontmatter must be a YAML mapping");
	const hasExplicitRevision = Object.hasOwn(front, "revision");
	const parsed = FeaturePageSchema.parse({ ...front, body: m[2].trim() });
	return { page: toFeaturePage(parsed), hasExplicitRevision };
}

export function parseFeatureMarkdown(raw: string): FeaturePage {
	return parseFeatureMarkdownWithMeta(raw).page;
}

export function serializeFeatureMarkdown(page: FeaturePage): string {
	const clean = redactFeaturePage(page);
	const repos: Record<string, unknown> = {};
	for (const repo of Object.keys(clean.repos).sort()) {
		const s = clean.repos[repo];
		if (!s) continue;
		repos[repo] = {
			paths: s.paths,
			symbols: s.symbols,
			...(s.notes !== undefined ? { notes: s.notes } : {}),
			...(s.notesLocked ? { notesLocked: true } : {}),
			...(s.verifiedSha !== undefined ? { verifiedSha: s.verifiedSha } : {}),
			...(s.lastAppliedSha !== undefined ? { lastAppliedSha: s.lastAppliedSha } : {}),
			touchesSinceVerified: s.touchesSinceVerified,
			stale: s.stale,
		};
	}
	const frontmatter = {
		slug: clean.slug,
		title: clean.title,
		summary: clean.summary,
		kind: clean.kind,
		tags: clean.tags,
		dependsOn: clean.dependsOn,
		revision: clean.revision,
		lockedFields: clean.lockedFields,
		repos,
		pinned: clean.pinned,
		sourcePRs: clean.sourcePRs.map((pr) => ({
			repo: pr.repo,
			pr: pr.pr,
			sha: pr.sha,
			title: pr.title,
			...(pr.summary !== undefined ? { summary: pr.summary } : {}),
			mergedAt: pr.mergedAt,
		})),
		updatedAt: clean.updatedAt,
	};
	const yamlText = stringifyYaml(frontmatter, { lineWidth: 100 }).trimEnd();
	const body = clean.body.trim();
	return body ? `---\n${yamlText}\n---\n\n${body}\n` : `---\n${yamlText}\n---\n`;
}

const GlossaryFileSchema = z.object({
	terms: z.array(GlossaryEntrySchema).default([]),
});

export function parseGlossaryYaml(raw: string): GlossaryEntry[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const parsedYaml: unknown = parseYaml(trimmed) as unknown;
	if (Array.isArray(parsedYaml)) {
		return z.array(GlossaryEntrySchema).parse(parsedYaml).map(toGlossaryEntry);
	}
	return GlossaryFileSchema.parse(parsedYaml ?? {}).terms.map(toGlossaryEntry);
}

export function serializeGlossaryYaml(entries: readonly GlossaryEntry[]): string {
	const clean = [...entries].sort((a, b) => a.term.localeCompare(b.term)).map(redactGlossaryEntry);
	return stringifyYaml(
		{
			terms: clean.map((e) => ({
				term: e.term,
				aliases: e.aliases,
				meaning: e.meaning,
				features: e.features,
				refs: e.refs.map((r) => ({
					repo: r.repo,
					path: r.path,
					...(r.symbol !== undefined ? { symbol: r.symbol } : {}),
				})),
				pinned: e.pinned,
				updatedAt: e.updatedAt,
			})),
		},
		{ lineWidth: 100 },
	);
}

/** Validate cross-references and uniqueness inside an AtlasBundle. */
export function validateBundle(bundle: AtlasBundle): { errors: string[]; warnings: string[] } {
	const errors: string[] = [];
	const warnings: string[] = [];
	const slugs = new Set<string>();
	for (const f of bundle.features) {
		if (slugs.has(f.slug)) errors.push(`duplicate feature slug: ${f.slug}`);
		slugs.add(f.slug);
		if (Object.keys(f.repos).length === 0) warnings.push(`feature "${f.slug}" has no repo slices`);
	}
	for (const f of bundle.features) {
		for (const dep of f.dependsOn) {
			if (!slugs.has(dep)) warnings.push(`feature "${f.slug}" dependsOn unknown slug "${dep}"`);
		}
	}
	const terms = new Set<string>();
	for (const g of bundle.glossary) {
		const key = g.term.trim().toLowerCase();
		if (terms.has(key)) errors.push(`duplicate glossary term: ${g.term}`);
		terms.add(key);
		for (const feat of g.features) {
			if (!slugs.has(feat)) warnings.push(`glossary term "${g.term}" references unknown feature "${feat}"`);
		}
	}
	return { errors, warnings };
}
