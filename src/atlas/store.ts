/**
 * Durable on-disk knowledge store under `/data/atlas/kb/`:
 *   - features/<slug>.md (YAML frontmatter + Markdown)
 *   - glossary.yml
 *   - journal.ndjson (append-only audit + undo log)
 *   - suggestions.json (queued new-feature suggestions from VM editor)
 *   - repo-cursors.json (per-repo lastAppliedSha for crash-replay idempotency)
 *
 * Enforces all cross-repo, pinned-note, locked-field, and optimistic revision invariants in code.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ATLAS_DEFAULTS } from "../config/constants.ts";
import { ConflictError, errorCode, NotFoundError, ValidationError } from "../core/errors.ts";
import { KeyedQueue } from "../core/keyed-queue.ts";
import { must } from "../core/must.ts";
import {
	type AtlasBundle,
	type AtlasSuggestion,
	AtlasSuggestionSchema,
	type FeatureKind,
	type FeaturePage,
	FeaturePageSchema,
	type GlossaryEntry,
	GlossaryEntrySchema,
	type JournalEntry,
	JournalEntrySchema,
	type JournalSource,
	type LockedField,
	matchesAnyAtlasPath,
	normalizeAtlasPath,
	parseFeatureMarkdown,
	parseGlossaryYaml,
	type PinnedNote,
	redactFeaturePage,
	redactGlossaryEntry,
	type RepoSlice,
	serializeFeatureMarkdown,
	serializeGlossaryYaml,
	SlugSchema,
	type SourcePr,
	toFeaturePage,
	toGlossaryEntry,
} from "./schema.ts";

export class RevisionConflictError extends ConflictError {
	readonly slug: string;
	readonly expectedRevision: number;
	readonly actualRevision: number;
	constructor(slug: string, expectedRevision: number, actualRevision: number) {
		super(`revision conflict for "${slug}": expected ${expectedRevision}, actual ${actualRevision}`, {
			slug,
			expectedRevision,
			actualRevision,
		});
		this.name = "RevisionConflictError";
		this.slug = slug;
		this.expectedRevision = expectedRevision;
		this.actualRevision = actualRevision;
	}
}

export class RevertConflictError extends ConflictError {
	constructor(message: string) {
		super(message);
		this.name = "RevertConflictError";
	}
}

export type RepoSliceInput = {
	readonly paths: readonly string[];
	readonly symbols?: readonly string[];
	readonly notes?: string;
	readonly notesLocked?: boolean;
	readonly verifiedSha?: string;
	readonly lastAppliedSha?: string;
	readonly touchesSinceVerified?: number;
	readonly stale?: boolean;
};

export type FeatureUpsertInput = {
	readonly slug: string;
	readonly title?: string;
	readonly summary?: string;
	readonly kind?: FeatureKind;
	readonly tags?: readonly string[];
	readonly dependsOn?: readonly string[];
	readonly repos: Readonly<Record<string, RepoSliceInput>>;
	readonly pinned?: readonly PinnedNote[];
	readonly sourcePRs?: readonly SourcePr[];
	readonly body?: string;
};

export type UpsertFeatureOptions = {
	readonly source: JournalSource;
	readonly actor: string;
	readonly restrictRepo?: string;
	readonly expectedRevision?: number;
	readonly force?: boolean;
	readonly replacePins?: boolean;
	readonly replaceRepos?: boolean;
	readonly removeRepos?: readonly string[];
	readonly lockFields?: readonly LockedField[];
	readonly skipJournal?: boolean;
};

export type CorrectFeatureInput = {
	readonly slug: string;
	readonly summary?: string;
	readonly body?: string;
	readonly repo?: string;
	readonly repoNotes?: string;
	readonly pinNote?: string;
	readonly expectedRevision?: number;
	readonly force?: boolean;
};

const RepoCursorsSchema = z.record(z.string(), z.string());
const SuggestionsFileSchema = z.array(AtlasSuggestionSchema);

function mergeSourcePrs(existing: readonly SourcePr[], incoming: readonly SourcePr[]): SourcePr[] {
	const byKey = new Map<string, SourcePr>();
	for (const p of existing) byKey.set(`${p.repo}#${p.pr}`, p);
	for (const p of incoming) byKey.set(`${p.repo}#${p.pr}`, p);
	return [...byKey.values()]
		.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt) || b.pr - a.pr)
		.slice(0, ATLAS_DEFAULTS.maxSourcePrsPerFeature);
}

function mergePins(
	existing: readonly PinnedNote[],
	incoming: readonly PinnedNote[],
	replacePins: boolean,
): PinnedNote[] {
	if (replacePins) return [...incoming];
	const byId = new Map<string, PinnedNote>();
	for (const p of existing) byId.set(p.id, p);
	for (const p of incoming) if (!byId.has(p.id)) byId.set(p.id, p);
	return [...byId.values()];
}

function normalizeSliceInput(
	input: RepoSliceInput,
	prev?: RepoSlice,
	preserveFreshness = false,
	isEditor = false,
): RepoSlice {
	const paths = [...new Set(input.paths.map(normalizeAtlasPath))];
	const symbols = [...new Set((input.symbols ?? prev?.symbols ?? []).map((s) => s.trim()).filter(Boolean))];
	const notesLocked = isEditor ? Boolean(prev?.notesLocked) : (input.notesLocked ?? Boolean(prev?.notesLocked));
	const notes = isEditor && prev?.notesLocked ? prev.notes : input.notes !== undefined ? input.notes : prev?.notes;
	const verifiedSha = input.verifiedSha ?? prev?.verifiedSha;
	const lastAppliedSha = input.lastAppliedSha ?? prev?.lastAppliedSha;
	const touchesSinceVerified =
		input.touchesSinceVerified !== undefined
			? input.touchesSinceVerified
			: preserveFreshness && prev
				? prev.touchesSinceVerified
				: 0;
	const stale = input.stale !== undefined ? input.stale : preserveFreshness && prev ? prev.stale : false;
	return {
		paths,
		symbols,
		...(notes !== undefined && notes.trim() !== "" ? { notes } : {}),
		...(notesLocked ? { notesLocked: true } : {}),
		...(verifiedSha !== undefined ? { verifiedSha } : {}),
		...(lastAppliedSha !== undefined ? { lastAppliedSha } : {}),
		touchesSinceVerified,
		stale,
	};
}

function glossaryEntryEqual(a: GlossaryEntry | undefined, b: GlossaryEntry | undefined): boolean {
	if (!a || !b) return a === b;
	if (a.term.toLowerCase() !== b.term.toLowerCase()) return false;
	if (a.meaning !== b.meaning || a.pinned !== b.pinned) return false;
	if (
		a.aliases.length !== b.aliases.length ||
		a.features.length !== b.features.length ||
		a.refs.length !== b.refs.length
	) {
		return false;
	}
	const aAliases = [...a.aliases].sort();
	const bAliases = [...b.aliases].sort();
	if (aAliases.some((v, i) => v !== bAliases[i])) return false;
	const aFeat = [...a.features].sort();
	const bFeat = [...b.features].sort();
	if (aFeat.some((v, i) => v !== bFeat[i])) return false;
	const fmtRef = (r: GlossaryEntry["refs"][number]) => `${r.repo}\0${r.path}\0${r.symbol ?? ""}`;
	const aRefs = a.refs.map(fmtRef).sort();
	const bRefs = b.refs.map(fmtRef).sort();
	return aRefs.every((v, i) => v === bRefs[i]);
}

function rewriteSlicePaths(
	paths: readonly string[],
	renames: Readonly<Record<string, string>>,
	deleted: ReadonlySet<string>,
	dirEmptyAtHead?: (dir: string) => boolean,
): { paths: string[]; changed: boolean } {
	let changed = false;
	const next: string[] = [];
	const renameEntries = Object.entries(renames);

	for (const pattern of paths) {
		if (deleted.has(pattern)) {
			changed = true;
			continue;
		}
		if (Object.hasOwn(renames, pattern)) {
			const renamed = renames[pattern];
			if (renamed) {
				next.push(renamed);
				changed = true;
				continue;
			}
		}
		if (pattern.endsWith("/") && (!dirEmptyAtHead || dirEmptyAtHead(pattern))) {
			const movedFromDir = renameEntries.filter(([oldP]) => oldP.startsWith(pattern));
			if (movedFromDir.length > 0) {
				const prefixes = new Set(
					movedFromDir.map(([oldP, newP]) => {
						const rel = oldP.slice(pattern.length);
						return newP.endsWith(rel) ? newP.slice(0, newP.length - rel.length) : "";
					}),
				);
				const onlyPrefix = prefixes.size === 1 ? [...prefixes][0] : undefined;
				if (onlyPrefix && onlyPrefix.endsWith("/")) {
					next.push(onlyPrefix);
					changed = true;
					continue;
				}
			}
		}
		next.push(pattern);
	}
	return { paths: [...new Set(next)], changed };
}

export class AtlasStore {
	readonly kbDir: string;
	readonly featuresDir: string;
	readonly glossaryPath: string;
	readonly journalPath: string;
	readonly suggestionsPath: string;
	readonly cursorsPath: string;
	readonly #queue = new KeyedQueue();

	constructor(atlasDir: string) {
		this.kbDir = join(atlasDir, "kb");
		this.featuresDir = join(this.kbDir, "features");
		this.glossaryPath = join(this.kbDir, "glossary.yml");
		this.journalPath = join(this.kbDir, "journal.ndjson");
		this.suggestionsPath = join(this.kbDir, "suggestions.json");
		this.cursorsPath = join(this.kbDir, "repo-cursors.json");
	}

	#featurePath(slug: string): string {
		const valid = SlugSchema.parse(slug);
		return join(this.featuresDir, `${valid}.md`);
	}

	async #writeAtomic(path: string, content: string): Promise<void> {
		await fs.mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
		await fs.writeFile(tmp, content, "utf8");
		await fs.rename(tmp, path).catch(async (e: unknown) => {
			await fs.rm(tmp, { force: true }).catch(() => undefined);
			throw e;
		});
	}

	async #appendJournal(entry: Omit<JournalEntry, "id" | "at">): Promise<JournalEntry> {
		const full: JournalEntry = {
			id: `j-${randomUUID().slice(0, 12)}`,
			at: new Date().toISOString(),
			...entry,
		};
		await fs.mkdir(this.kbDir, { recursive: true });
		await fs.appendFile(this.journalPath, `${JSON.stringify(full)}\n`, "utf8");
		return full;
	}

	async #readFeatureUnlocked(slug: string): Promise<FeaturePage | undefined> {
		const path = this.#featurePath(slug);
		try {
			return parseFeatureMarkdown(await fs.readFile(path, "utf8"));
		} catch (e: unknown) {
			if (errorCode(e) === "ENOENT") return undefined;
			throw e;
		}
	}

	async #listFeaturesUnlocked(): Promise<FeaturePage[]> {
		const files = await fs.readdir(this.featuresDir).catch((e: unknown): string[] => {
			if (errorCode(e) === "ENOENT") return [];
			throw e;
		});
		const pages: FeaturePage[] = [];
		for (const f of files.filter((x) => x.endsWith(".md")).sort()) {
			const raw = await fs.readFile(join(this.featuresDir, f), "utf8");
			pages.push(parseFeatureMarkdown(raw));
		}
		return pages;
	}

	async #readGlossaryUnlocked(): Promise<GlossaryEntry[]> {
		try {
			return parseGlossaryYaml(await fs.readFile(this.glossaryPath, "utf8"));
		} catch (e: unknown) {
			if (errorCode(e) === "ENOENT") return [];
			throw e;
		}
	}

	async #readCursorsUnlocked(): Promise<Record<string, string>> {
		try {
			return RepoCursorsSchema.parse(JSON.parse(await fs.readFile(this.cursorsPath, "utf8")));
		} catch (e: unknown) {
			if (errorCode(e) === "ENOENT") return {};
			throw e;
		}
	}

	async #readSuggestionsUnlocked(): Promise<AtlasSuggestion[]> {
		try {
			return SuggestionsFileSchema.parse(JSON.parse(await fs.readFile(this.suggestionsPath, "utf8")));
		} catch (e: unknown) {
			if (errorCode(e) === "ENOENT") return [];
			throw e;
		}
	}

	async listFeatures(): Promise<FeaturePage[]> {
		return this.#listFeaturesUnlocked();
	}

	async getFeature(slug: string): Promise<FeaturePage | undefined> {
		return this.#readFeatureUnlocked(slug);
	}

	async getGlossary(): Promise<GlossaryEntry[]> {
		return this.#readGlossaryUnlocked();
	}

	async listSuggestions(): Promise<AtlasSuggestion[]> {
		return this.#readSuggestionsUnlocked();
	}

	async exportBundle(): Promise<AtlasBundle> {
		const [features, glossary] = await Promise.all([this.#listFeaturesUnlocked(), this.#readGlossaryUnlocked()]);
		return { version: 1, features, glossary };
	}

	async hasRepo(repo: string): Promise<boolean> {
		const features = await this.#listFeaturesUnlocked();
		return features.some((f) => Object.hasOwn(f.repos, repo));
	}

	async knownRepos(): Promise<string[]> {
		const features = await this.#listFeaturesUnlocked();
		const repos = new Set<string>();
		for (const f of features) for (const r of Object.keys(f.repos)) repos.add(r);
		return [...repos].sort();
	}

	async getLastMechanicalSha(repo: string): Promise<string | undefined> {
		return this.#queue.run("kb", async () => {
			const cursors = await this.#readCursorsUnlocked();
			return cursors[repo];
		});
	}

	async listJournal(limit = 50): Promise<JournalEntry[]> {
		let raw = "";
		try {
			raw = await fs.readFile(this.journalPath, "utf8");
		} catch (e: unknown) {
			if (errorCode(e) === "ENOENT") return [];
			throw e;
		}
		const entries: JournalEntry[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const parsed = JournalEntrySchema.safeParse(JSON.parse(line));
				if (parsed.success) entries.push(parsed.data);
			} catch {
				/* ignore malformed historical line */
			}
		}
		return entries.slice(-Math.max(1, limit)).reverse();
	}

	async #writeFeatureUnlocked(
		input: FeatureUpsertInput,
		opts: UpsertFeatureOptions,
	): Promise<{ page: FeaturePage; before: FeaturePage | null }> {
		const slug = SlugSchema.parse(input.slug);
		const existing = (await this.#readFeatureUnlocked(slug)) ?? null;
		if (opts.expectedRevision !== undefined && !opts.force) {
			const actual = existing?.revision ?? 0;
			if (actual !== opts.expectedRevision) {
				throw new RevisionConflictError(slug, opts.expectedRevision, actual);
			}
		}

		const isEditor = opts.source === "editor";
		const mergedRepos: Record<string, RepoSlice> = {};
		if (opts.restrictRepo) {
			if (existing) {
				for (const [r, s] of Object.entries(existing.repos)) mergedRepos[r] = s;
			}
			const incomingSlice = input.repos[opts.restrictRepo];
			if (incomingSlice) {
				mergedRepos[opts.restrictRepo] = normalizeSliceInput(
					incomingSlice,
					existing?.repos[opts.restrictRepo],
					true,
					isEditor,
				);
			}
		} else {
			if (!opts.replaceRepos && existing) {
				for (const [r, s] of Object.entries(existing.repos)) mergedRepos[r] = s;
			}
			for (const dropRepo of opts.removeRepos ?? []) {
				delete mergedRepos[dropRepo];
			}
			for (const [r, s] of Object.entries(input.repos)) {
				mergedRepos[r] = normalizeSliceInput(s, existing?.repos[r], s.verifiedSha === undefined, isEditor);
			}
		}

		const multiRepo = Object.keys(mergedRepos).length > 1;
		const locked = new Set<LockedField>(existing?.lockedFields ?? []);
		for (const lf of opts.lockFields ?? []) locked.add(lf);

		const keepSharedFromExisting = isEditor && existing !== null && multiRepo;

		const rawTitle = keepSharedFromExisting
			? existing.title
			: isEditor && existing && locked.has("title")
				? existing.title
				: (input.title ?? existing?.title);
		const rawSummary = keepSharedFromExisting
			? existing.summary
			: isEditor && existing && locked.has("summary")
				? existing.summary
				: (input.summary ?? existing?.summary);
		const rawBody = keepSharedFromExisting
			? existing.body
			: isEditor && existing && locked.has("body")
				? existing.body
				: (input.body ?? existing?.body ?? "");

		if (!rawTitle || !rawSummary) {
			throw new ValidationError(`feature "${slug}" requires title and summary`);
		}

		const kind = keepSharedFromExisting ? existing.kind : (input.kind ?? existing?.kind ?? "product");
		const tags = keepSharedFromExisting ? existing.tags : [...(input.tags ?? existing?.tags ?? [])];
		const dependsOn = isEditor ? [...(existing?.dependsOn ?? [])] : [...(input.dependsOn ?? existing?.dependsOn ?? [])];

		const pinned = isEditor
			? [...(existing?.pinned ?? [])]
			: mergePins(existing?.pinned ?? [], input.pinned ?? [], Boolean(opts.replacePins));

		const sourcePRs = mergeSourcePrs(existing?.sourcePRs ?? [], input.sourcePRs ?? []);
		const candidate = toFeaturePage(
			FeaturePageSchema.parse({
				slug,
				title: rawTitle,
				summary: rawSummary,
				kind,
				tags,
				dependsOn,
				revision: (existing?.revision ?? 0) + 1,
				lockedFields: [...locked],
				repos: mergedRepos,
				pinned,
				sourcePRs,
				updatedAt: new Date().toISOString(),
				body: rawBody,
			}),
		);
		const finalPage = redactFeaturePage(candidate);
		await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(finalPage));
		if (!opts.skipJournal) {
			await this.#appendJournal({
				actor: opts.actor,
				source: opts.source,
				action: existing ? "update_feature" : "create_feature",
				target: `feature:${slug}`,
				before: existing,
				after: finalPage,
			});
		}
		return { page: finalPage, before: existing };
	}

	upsertFeature(input: FeatureUpsertInput, opts: UpsertFeatureOptions): Promise<FeaturePage> {
		return this.#queue.run("kb", async () => {
			const { page } = await this.#writeFeatureUnlocked(input, opts);
			return page;
		});
	}

	deleteFeature(slug: string, opts: { actor: string; source: "mcp" | "sync" }): Promise<boolean> {
		return this.#queue.run("kb", async () => {
			const existing = await this.#readFeatureUnlocked(slug);
			if (!existing) return false;
			await fs.rm(this.#featurePath(slug), { force: true });
			await this.#appendJournal({
				actor: opts.actor,
				source: opts.source,
				action: "delete_feature",
				target: `feature:${slug}`,
				before: existing,
				after: null,
			});
			return true;
		});
	}

	pinNote(slug: string, note: { text: string; author: string }): Promise<{ page: FeaturePage; pin: PinnedNote }> {
		return this.#queue.run("kb", async () => {
			const existing = await this.#readFeatureUnlocked(slug);
			if (!existing) throw new NotFoundError(`unknown feature "${slug}"`);
			const pin: PinnedNote = {
				id: `pin-${randomUUID().slice(0, 8)}`,
				text: note.text.trim(),
				author: note.author.trim() || "mcp-user",
				createdAt: new Date().toISOString(),
			};
			const next = redactFeaturePage(
				toFeaturePage(
					FeaturePageSchema.parse({
						...existing,
						pinned: [...existing.pinned, pin],
						revision: existing.revision + 1,
						updatedAt: new Date().toISOString(),
					}),
				),
			);
			await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(next));
			await this.#appendJournal({
				actor: pin.author,
				source: "mcp",
				action: "pin_note",
				target: `feature:${slug}`,
				before: existing,
				after: next,
			});
			return { page: next, pin: must(next.pinned.at(-1), "missing appended pin") };
		});
	}

	unpinNote(slug: string, pinId: string, actor: string): Promise<{ page: FeaturePage; removed: boolean }> {
		return this.#queue.run("kb", async () => {
			const existing = await this.#readFeatureUnlocked(slug);
			if (!existing) throw new NotFoundError(`unknown feature "${slug}"`);
			const filtered = existing.pinned.filter((p) => p.id !== pinId);
			if (filtered.length === existing.pinned.length) return { page: existing, removed: false };
			const next = redactFeaturePage({
				...existing,
				pinned: filtered,
				revision: existing.revision + 1,
				updatedAt: new Date().toISOString(),
			});
			await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(next));
			await this.#appendJournal({
				actor,
				source: "mcp",
				action: "unpin_note",
				target: `feature:${slug}`,
				before: existing,
				after: next,
			});
			return { page: next, removed: true };
		});
	}

	applyCorrection(input: CorrectFeatureInput, actor: string): Promise<FeaturePage> {
		return this.#queue.run("kb", async () => {
			const existing = await this.#readFeatureUnlocked(input.slug);
			if (!existing) throw new NotFoundError(`unknown feature "${input.slug}"`);
			if (input.expectedRevision !== undefined && !input.force && input.expectedRevision !== existing.revision) {
				throw new RevisionConflictError(input.slug, input.expectedRevision, existing.revision);
			}
			const lockFields: LockedField[] = [...existing.lockedFields];
			if (input.summary !== undefined && !lockFields.includes("summary")) lockFields.push("summary");
			if (input.body !== undefined && !lockFields.includes("body")) lockFields.push("body");

			const repos: Record<string, RepoSlice> = { ...existing.repos };
			if (input.repo !== undefined && input.repoNotes !== undefined) {
				const prevSlice = repos[input.repo];
				if (!prevSlice) throw new NotFoundError(`feature "${input.slug}" has no slice for repo "${input.repo}"`);
				repos[input.repo] = { ...prevSlice, notes: input.repoNotes, notesLocked: true };
			}

			const pinned = [...existing.pinned];
			if (input.pinNote?.trim()) {
				pinned.push({
					id: `pin-${randomUUID().slice(0, 8)}`,
					text: input.pinNote.trim(),
					author: actor,
					createdAt: new Date().toISOString(),
				});
			}

			const next = redactFeaturePage(
				toFeaturePage(
					FeaturePageSchema.parse({
						...existing,
						summary: input.summary ?? existing.summary,
						body: input.body ?? existing.body,
						lockedFields: lockFields,
						repos,
						pinned,
						revision: existing.revision + 1,
						updatedAt: new Date().toISOString(),
					}),
				),
			);
			await this.#writeAtomic(this.#featurePath(input.slug), serializeFeatureMarkdown(next));
			await this.#appendJournal({
				actor,
				source: "mcp",
				action: "correct_feature",
				target: `feature:${input.slug}`,
				before: existing,
				after: next,
			});
			return next;
		});
	}

	upsertGlossary(
		entries: readonly Omit<GlossaryEntry, "updatedAt">[],
		opts: { source: JournalSource; actor: string; deleteTerms?: readonly string[]; skipJournal?: boolean },
	): Promise<GlossaryEntry[]> {
		return this.#queue.run("kb", async () => {
			const before = await this.#readGlossaryUnlocked();
			const byKey = new Map<string, GlossaryEntry>();
			for (const e of before) byKey.set(e.term.toLowerCase(), e);
			const now = new Date().toISOString();

			for (const del of opts.deleteTerms ?? []) {
				const k = del.trim().toLowerCase();
				const cur = byKey.get(k);
				if (cur && opts.source === "editor" && cur.pinned) continue;
				byKey.delete(k);
			}
			for (const inc of entries) {
				const k = inc.term.trim().toLowerCase();
				const cur = byKey.get(k);
				if (cur && opts.source === "editor" && cur.pinned) continue;
				byKey.set(
					k,
					redactGlossaryEntry(
						toGlossaryEntry({
							term: inc.term,
							aliases: [...inc.aliases],
							meaning: inc.meaning,
							features: [...inc.features],
							refs: inc.refs.map((r) => ({ ...r })),
							pinned: opts.source === "editor" ? false : inc.pinned || Boolean(cur?.pinned),
							updatedAt: now,
						}),
					),
				);
			}
			const after = [...byKey.values()].sort((a, b) => a.term.localeCompare(b.term));
			await this.#writeAtomic(this.glossaryPath, serializeGlossaryYaml(after));
			if (!opts.skipJournal) {
				await this.#appendJournal({
					actor: opts.actor,
					source: opts.source,
					action: "upsert_glossary",
					target: "glossary",
					before,
					after,
				});
			}
			return after;
		});
	}

	/**
	 * Deterministically apply git renames, deletions, and staleness touches for `repo` at `sha`.
	 * Crash-replay idempotent per `(repo, sha)` via `repo-cursors.json` and `slice.lastAppliedSha`.
	 */
	recordRepoChanges(
		repo: string,
		input: {
			readonly sha: string;
			readonly renames: Readonly<Record<string, string>>;
			readonly deleted: ReadonlySet<string>;
			readonly changedPaths: readonly string[];
			readonly staleAfterTouches: number;
			readonly forceStale?: boolean;
			readonly dirEmptyAtHead?: (dir: string) => boolean;
		},
	): Promise<{ matchedSlugs: string[]; updated: number; alreadyApplied: boolean }> {
		return this.#queue.run("kb", async () => {
			const cursors = await this.#readCursorsUnlocked();
			const features = await this.#listFeaturesUnlocked();
			const prePaths = [
				...new Set([
					...input.changedPaths,
					...input.deleted,
					...Object.keys(input.renames),
					...Object.values(input.renames),
				]),
			];
			const matchedSlugs: string[] = [];
			for (const f of features) {
				const slice = f.repos[repo];
				if (!slice) continue;
				const { paths: rewritten } = rewriteSlicePaths(slice.paths, input.renames, input.deleted, input.dirEmptyAtHead);
				const hit =
					prePaths.some((p) => matchesAnyAtlasPath(p, slice.paths)) ||
					prePaths.some((p) => matchesAnyAtlasPath(p, rewritten));
				if (hit || input.forceStale) matchedSlugs.push(f.slug);
			}
			if (cursors[repo] === input.sha) {
				return { matchedSlugs, updated: 0, alreadyApplied: true };
			}

			let updated = 0;
			const now = new Date().toISOString();
			for (const f of features) {
				const slice = f.repos[repo];
				if (!slice || slice.lastAppliedSha === input.sha) continue;
				const { paths: nextPaths, changed: pathChanged } = rewriteSlicePaths(
					slice.paths,
					input.renames,
					input.deleted,
					input.dirEmptyAtHead,
				);
				const touched = matchedSlugs.includes(f.slug);
				if (!touched && !pathChanged && !input.forceStale) continue;
				const touches = touched || input.forceStale ? slice.touchesSinceVerified + 1 : slice.touchesSinceVerified;
				const stale = Boolean(input.forceStale) || touches >= input.staleAfterTouches;
				const nextSlice: RepoSlice = {
					...slice,
					paths: nextPaths,
					lastAppliedSha: input.sha,
					touchesSinceVerified: touches,
					stale,
				};
				const nextPage: FeaturePage = {
					...f,
					revision: f.revision + 1,
					repos: { ...f.repos, [repo]: nextSlice },
					updatedAt: now,
				};
				await this.#writeAtomic(this.#featurePath(f.slug), serializeFeatureMarkdown(nextPage));
				await this.#appendJournal({
					actor: "bumblebee-atlas-editor",
					source: "editor",
					action: "record_repo_changes",
					target: `feature:${f.slug}`,
					before: f,
					after: nextPage,
				});
				updated++;
			}
			cursors[repo] = input.sha;
			await this.#writeAtomic(this.cursorsPath, JSON.stringify(cursors, null, 2));
			return { matchedSlugs, updated, alreadyApplied: false };
		});
	}

	markVerified(
		slugs: readonly string[],
		repo: string,
		sha: string,
		sourcePRs: readonly SourcePr[] = [],
	): Promise<number> {
		return this.#queue.run("kb", async () => {
			let updated = 0;
			const now = new Date().toISOString();
			for (const slug of new Set(slugs)) {
				const existing = await this.#readFeatureUnlocked(slug);
				const slice = existing?.repos[repo];
				if (!existing || !slice) continue;
				const nextSlice: RepoSlice = {
					...slice,
					verifiedSha: sha,
					lastAppliedSha: sha,
					touchesSinceVerified: 0,
					stale: false,
				};
				const nextPage: FeaturePage = redactFeaturePage({
					...existing,
					revision: existing.revision + 1,
					repos: { ...existing.repos, [repo]: nextSlice },
					sourcePRs: mergeSourcePrs(existing.sourcePRs, sourcePRs),
					updatedAt: now,
				});
				await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(nextPage));
				await this.#appendJournal({
					actor: "bumblebee-atlas-editor",
					source: "editor",
					action: "mark_verified",
					target: `feature:${slug}`,
					before: existing,
					after: nextPage,
				});
				updated++;
			}
			return updated;
		});
	}

	importBundle(
		bundle: AtlasBundle,
		opts: {
			readonly actor: string;
			readonly replacePins?: boolean;
			readonly replaceRepos?: boolean;
			readonly force?: boolean;
			readonly expectedRevisions?: Readonly<Record<string, number>>;
		},
	): Promise<{ features: number; glossary: number }> {
		return this.#queue.run("kb", async () => {
			const beforeFeatures = await this.#listFeaturesUnlocked();
			const beforeGlossary = await this.#readGlossaryUnlocked();
			const bySlug = new Map(beforeFeatures.map((f) => [f.slug, f]));
			if (!opts.force && opts.expectedRevisions) {
				for (const [slug, expected] of Object.entries(opts.expectedRevisions)) {
					const actual = bySlug.get(slug)?.revision ?? 0;
					if (actual !== expected) throw new RevisionConflictError(slug, expected, actual);
				}
			}
			const afterFeatures: FeaturePage[] = [];
			for (const f of bundle.features) {
				const { page } = await this.#writeFeatureUnlocked(f, {
					source: "sync",
					actor: opts.actor,
					...(opts.replacePins !== undefined ? { replacePins: opts.replacePins } : {}),
					...(opts.replaceRepos !== undefined ? { replaceRepos: opts.replaceRepos } : {}),
					force: true,
					skipJournal: true,
				});
				afterFeatures.push(page);
			}
			const afterGlossary = await this.#upsertGlossaryUnlocked(bundle.glossary, {
				source: "sync",
				actor: opts.actor,
				skipJournal: true,
			});
			await this.#appendJournal({
				actor: opts.actor,
				source: "sync",
				action: "import_bundle",
				target: "bundle",
				before: { version: 1, features: beforeFeatures, glossary: beforeGlossary },
				after: { version: 1, features: await this.#listFeaturesUnlocked(), glossary: afterGlossary },
			});
			return { features: afterFeatures.length, glossary: afterGlossary.length };
		});
	}

	async #upsertGlossaryUnlocked(
		entries: readonly GlossaryEntry[],
		opts: { source: JournalSource; actor: string; skipJournal?: boolean },
	): Promise<GlossaryEntry[]> {
		const before = await this.#readGlossaryUnlocked();
		const byKey = new Map<string, GlossaryEntry>();
		for (const e of before) byKey.set(e.term.toLowerCase(), e);
		const now = new Date().toISOString();
		for (const inc of entries) {
			byKey.set(
				inc.term.trim().toLowerCase(),
				redactGlossaryEntry(
					toGlossaryEntry({
						term: inc.term,
						aliases: [...inc.aliases],
						meaning: inc.meaning,
						features: [...inc.features],
						refs: inc.refs.map((r) => ({ ...r })),
						pinned: inc.pinned || Boolean(byKey.get(inc.term.trim().toLowerCase())?.pinned),
						updatedAt: inc.updatedAt || now,
					}),
				),
			);
		}
		const after = [...byKey.values()].sort((a, b) => a.term.localeCompare(b.term));
		await this.#writeAtomic(this.glossaryPath, serializeGlossaryYaml(after));
		if (!opts.skipJournal) {
			await this.#appendJournal({
				actor: opts.actor,
				source: opts.source,
				action: "upsert_glossary",
				target: "glossary",
				before,
				after,
			});
		}
		return after;
	}

	addSuggestions(items: readonly Omit<AtlasSuggestion, "id" | "createdAt">[]): Promise<AtlasSuggestion[]> {
		if (items.length === 0) return Promise.resolve([]);
		return this.#queue.run("kb", async () => {
			const cur = await this.#readSuggestionsUnlocked();
			const byKey = new Map<string, AtlasSuggestion>();
			for (const s of cur) byKey.set(`${s.repo}:${s.suggestedSlug}`, s);
			const now = new Date().toISOString();
			const added: AtlasSuggestion[] = [];
			for (const it of items) {
				const key = `${it.repo}:${it.suggestedSlug}`;
				const entry: AtlasSuggestion = {
					...it,
					paths: it.paths.map(normalizeAtlasPath),
					id: `sug-${randomUUID().slice(0, 8)}`,
					createdAt: now,
				};
				byKey.delete(key);
				byKey.set(key, entry);
				added.push(entry);
			}
			const all = [...byKey.values()].slice(-100);
			await this.#writeAtomic(this.suggestionsPath, JSON.stringify(all, null, 2));
			return added;
		});
	}

	revertJournalEntry(entryId: string, actor: string, opts?: { readonly force?: boolean }): Promise<JournalEntry> {
		return this.#queue.run("kb", async () => {
			let raw = "";
			try {
				raw = await fs.readFile(this.journalPath, "utf8");
			} catch (e: unknown) {
				if (errorCode(e) === "ENOENT") throw new NotFoundError(`journal entry "${entryId}" not found`);
				throw e;
			}
			let target: JournalEntry | undefined;
			for (const line of raw.split("\n")) {
				if (!line.trim()) continue;
				try {
					const parsed = JournalEntrySchema.safeParse(JSON.parse(line));
					if (parsed.success && parsed.data.id === entryId) target = parsed.data;
				} catch {
					/* ignore malformed historical line */
				}
			}
			if (!target) throw new NotFoundError(`journal entry "${entryId}" not found`);

			if (target.action === "import_bundle" || target.target === "bundle") {
				const BundleSnapSchema = z.object({
					version: z.literal(1),
					features: z.array(FeaturePageSchema),
					glossary: z.array(GlossaryEntrySchema),
				});
				const beforeParsed = BundleSnapSchema.parse(target.before);
				const afterParsed = BundleSnapSchema.parse(target.after);
				const beforeFeat = new Map(beforeParsed.features.map((f) => [f.slug, toFeaturePage(f)]));
				const afterFeat = new Map(afterParsed.features.map((f) => [f.slug, toFeaturePage(f)]));
				const allSlugs = new Set([...beforeFeat.keys(), ...afterFeat.keys()]);
				const touchedSlugs = [...allSlugs].filter((slug) => {
					const bf = beforeFeat.get(slug);
					const af = afterFeat.get(slug);
					return !bf || !af || bf.revision !== af.revision;
				});

				const beforeGloss = new Map(beforeParsed.glossary.map((g) => [g.term.toLowerCase(), toGlossaryEntry(g)]));
				const afterGloss = new Map(afterParsed.glossary.map((g) => [g.term.toLowerCase(), toGlossaryEntry(g)]));
				const touchedGlossKeys = [...new Set([...beforeGloss.keys(), ...afterGloss.keys()])].filter(
					(k) => !glossaryEntryEqual(beforeGloss.get(k), afterGloss.get(k)),
				);

				const curBySlug = new Map<string, FeaturePage | null>();
				for (const slug of touchedSlugs) {
					const cur = (await this.#readFeatureUnlocked(slug)) ?? null;
					curBySlug.set(slug, cur);
					if (!opts?.force) {
						const expectedRev = afterFeat.get(slug)?.revision ?? 0;
						const actualRev = cur?.revision ?? 0;
						if (actualRev !== expectedRev) throw new RevisionConflictError(slug, expectedRev, actualRev);
					}
				}
				const curGlossary = await this.#readGlossaryUnlocked();
				const curGlossMap = new Map(curGlossary.map((g) => [g.term.toLowerCase(), g]));
				if (!opts?.force) {
					for (const k of touchedGlossKeys) {
						if (!glossaryEntryEqual(curGlossMap.get(k), afterGloss.get(k))) {
							throw new RevertConflictError(`glossary term "${k}" changed after entry "${entryId}"`);
						}
					}
				}

				const beforeAll = await this.#listFeaturesUnlocked();
				const now = new Date().toISOString();
				for (const slug of touchedSlugs) {
					const prev = beforeFeat.get(slug);
					const cur = curBySlug.get(slug) ?? null;
					if (!prev) {
						await fs.rm(this.#featurePath(slug), { force: true });
					} else {
						const page = redactFeaturePage({
							...prev,
							revision: Math.max((cur?.revision ?? 0) + 1, prev.revision + 1),
							updatedAt: now,
						});
						await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(page));
					}
				}
				for (const k of touchedGlossKeys) {
					const prev = beforeGloss.get(k);
					if (!prev) curGlossMap.delete(k);
					else curGlossMap.set(k, redactGlossaryEntry({ ...prev, updatedAt: now }));
				}
				const nextGlossary = [...curGlossMap.values()].sort((a, b) => a.term.localeCompare(b.term));
				if (touchedGlossKeys.length > 0) {
					await this.#writeAtomic(this.glossaryPath, serializeGlossaryYaml(nextGlossary));
				}
				return this.#appendJournal({
					actor,
					source: "revert",
					action: `revert:${target.id}`,
					target: "bundle",
					before: { version: 1, features: beforeAll, glossary: curGlossary },
					after: { version: 1, features: await this.#listFeaturesUnlocked(), glossary: nextGlossary },
				});
			}

			if (target.target.startsWith("feature:")) {
				const slug = SlugSchema.parse(target.target.slice("feature:".length));
				const cur = (await this.#readFeatureUnlocked(slug)) ?? null;
				const afterPage = target.after === null ? null : toFeaturePage(FeaturePageSchema.parse(target.after));
				if (!opts?.force) {
					const expectedRev = afterPage?.revision ?? 0;
					const actualRev = cur?.revision ?? 0;
					if (actualRev !== expectedRev) throw new RevisionConflictError(slug, expectedRev, actualRev);
				}
				let nextState: FeaturePage | null = null;
				if (target.before === null) {
					await fs.rm(this.#featurePath(slug), { force: true });
				} else {
					const prev = toFeaturePage(FeaturePageSchema.parse(target.before));
					nextState = redactFeaturePage({
						...prev,
						revision: Math.max((cur?.revision ?? 0) + 1, prev.revision + 1),
						updatedAt: new Date().toISOString(),
					});
					await this.#writeAtomic(this.#featurePath(slug), serializeFeatureMarkdown(nextState));
				}
				return this.#appendJournal({
					actor,
					source: "revert",
					action: `revert:${target.id}`,
					target: target.target,
					before: cur,
					after: nextState,
				});
			}

			if (target.target === "glossary") {
				const cur = await this.#readGlossaryUnlocked();
				const curMap = new Map(cur.map((g) => [g.term.toLowerCase(), g]));
				const beforeArr = z
					.array(GlossaryEntrySchema)
					.parse(target.before ?? [])
					.map(toGlossaryEntry);
				const afterArr = z
					.array(GlossaryEntrySchema)
					.parse(target.after ?? [])
					.map(toGlossaryEntry);
				const beforeMap = new Map(beforeArr.map((g) => [g.term.toLowerCase(), g]));
				const afterMap = new Map(afterArr.map((g) => [g.term.toLowerCase(), g]));
				const touchedKeys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].filter(
					(k) => !glossaryEntryEqual(beforeMap.get(k), afterMap.get(k)),
				);
				if (!opts?.force) {
					for (const k of touchedKeys) {
						if (!glossaryEntryEqual(curMap.get(k), afterMap.get(k))) {
							throw new RevertConflictError(`glossary term "${k}" changed after entry "${entryId}"`);
						}
					}
				}
				const now = new Date().toISOString();
				for (const k of touchedKeys) {
					const prev = beforeMap.get(k);
					if (!prev) curMap.delete(k);
					else curMap.set(k, redactGlossaryEntry({ ...prev, updatedAt: now }));
				}
				const next = [...curMap.values()].sort((a, b) => a.term.localeCompare(b.term));
				await this.#writeAtomic(this.glossaryPath, serializeGlossaryYaml(next));
				return this.#appendJournal({
					actor,
					source: "revert",
					action: `revert:${target.id}`,
					target: "glossary",
					before: cur,
					after: next,
				});
			}

			throw new ValidationError(`cannot revert unsupported journal target "${target.target}"`);
		});
	}
}
