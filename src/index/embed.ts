/**
 * Similarity index for the design check's reuse sweep (Gemini Embedding 2):
 *
 *   chunk: symbol-ish blocks of source files (top-level declaration boundaries, max 45 lines / 1800 bytes);
 *          imports/banners/tests dropped.
 *   embed: Gemini `gemini-embedding-2` (`batchEmbedContents`, dimensions 768, L2-normalized), asymmetric
 *          doc (`title: <path> | text: <body>`) vs query (`task: code retrieval | query: <sentence>`) prompts;
 *          every vector cached by sha256(model + dims + chunkerVersion + promptVersion + text) in a content-addressed
 *          cache, so unchanged code is never re-embedded.
 *   store: per repo snapshot `<dir>/<sha>.json` (chunk metadata + versions) + `<sha>.f32` (matrix), atomic `current`.
 *   overlay: zero-copy PR-head overlay (`snapshotAt`) re-chunking only files changed since merge-base.
 *   search: brute-force cosine top-k in memory, yielding via setImmediate between queries.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { EMBED_DEFAULTS } from "../config/constants.ts";
import type { EmbedConfig } from "../config/env.ts";
import { pool } from "../core/async.ts";
import { errorCode } from "../core/errors.ts";
import { KeyedQueue } from "../core/keyed-queue.ts";
import { must } from "../core/must.ts";
import { git } from "../git/workspace.ts";
import { listBlobs, readBlobs } from "./blobs.ts";

const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rb|rs|vue|svelte|css)$/;
const SKIP =
	/(^|\/)(node_modules|dist|build|vendor|\.next|\.nuxt|coverage|__generated__|generated|migrations|__tests__|tests?)\/|\.min\.js$|\.d\.ts$|\.gen\.[jt]sx?$|\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|\/)test_[^/]*\.py$|(^|\/)(package-lock|pnpm-lock|yarn)\b/;

export type Chunk = { path: string; start: number; end: number; hash: string; text: string };

export function isIndexable(path: string): boolean {
	return SOURCE.test(path) && !SKIP.test(path);
}

const BOILER =
	/^\s*(import\s|from\s+\S+\s+import|export\s*\{|export\s*\*|\}\s*from\s|package\s|#!|\/\/|#\s|\/\*|\*|"""|''')/;

const bytes = (t: string) => Buffer.byteLength(t, "utf8");

/** Asymmetric Gemini Embedding 2 document prompt (mirrors ~/.agents/skills/design-review/scripts/code_search.py). */
const docEmbedText = (c: { path: string; text: string }) => `title: ${c.path} | text: ${c.text}`;

/** Asymmetric Gemini Embedding 2 query prompt. */
const queryEmbedText = (sentence: string) => `task: code retrieval | query: ${sentence}`;

const GeminiBatchResponseSchema = z.object({
	embeddings: z.array(
		z.object({
			values: z.array(z.number().refine(Number.isFinite)),
		}),
	),
});

const SnapshotMetaSchema = z.object({
	sha: z.string(),
	model: z.string(),
	dims: z.number().int().positive(),
	chunkerVersion: z.number().int().optional(),
	promptVersion: z.number().int().optional(),
	chunks: z.array(
		z.object({
			path: z.string(),
			start: z.number(),
			end: z.number(),
			hash: z.string(),
		}),
	),
});

function isBoilerplate(text: string): boolean {
	const body = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (body.length === 0) return true;
	const noise = body.filter(
		(l) => BOILER.test(l) || l === ")" || l === "}" || l === "};" || l === "});" || l === "]",
	).length;
	return noise / body.length >= 0.6;
}

/**
 * Split a file into symbol-sized chunks: start a chunk at each top-level declaration; a declaration longer than
 * `chunkLines` lines or `chunkBytes` bytes continues in further chunks. Import/comment-only boilerplate is dropped.
 */
export function chunkFile(
	path: string,
	text: string,
	model: string = EMBED_DEFAULTS.model,
	dims: number = EMBED_DEFAULTS.dims,
): Chunk[] {
	const lines = text.split("\n");
	const starts: number[] = [];
	const decl =
		/^(export\s+)?(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum|def|func|struct)\b|^(export\s+)?[A-Za-z_$][\w$]*\s*[:=]\s*(async\s*)?\(|^@\w+|^(pub\s+)?(fn|impl|struct|trait)\b/;
	for (const [i, line] of lines.entries()) if (decl.test(line)) starts.push(i);
	if (starts.length === 0) for (let i = 0; i < lines.length; i += EMBED_DEFAULTS.chunkLines) starts.push(i);
	const budget = Math.max(400, EMBED_DEFAULTS.chunkBytes - bytes(path) - 20);
	const chunks: Chunk[] = [];
	for (const [k, startLine] of starts.entries()) {
		let s = startLine;
		let stop = starts[k + 1] ?? lines.length;
		while (s < stop) {
			const line = lines[s];
			if (line === undefined || (line.trim() !== "" && !BOILER.test(line))) break;
			s++;
		}
		// Strip trailing comments/blank lines belonging to the next declaration so short functions aren't dropped as boilerplate.
		while (stop > s) {
			const tail = lines[stop - 1];
			if (tail !== undefined && tail.trim() !== "" && !BOILER.test(tail)) break;
			stop--;
		}
		while (s < stop) {
			let e = s;
			let used = 0;
			while (e < stop && e - s < EMBED_DEFAULTS.chunkLines) {
				const line = lines[e];
				if (line === undefined) break;
				const sz = bytes(line) + 1;
				if (e > s && used + sz > budget) break;
				used += sz;
				e++;
			}
			let body = lines.slice(s, e).join("\n");
			while (bytes(body) > budget) body = body.slice(0, Math.floor(body.length * 0.9));
			body = body.trimEnd();
			if (body.trim().length >= 40 && !isBoilerplate(body)) {
				const t = docEmbedText({ path, text: body });
				chunks.push({
					path,
					start: s + 1,
					end: e,
					hash: createHash("sha256")
						.update(`${model}:${dims}:c${EMBED_DEFAULTS.chunkerVersion}:p${EMBED_DEFAULTS.promptVersion}\n${t}`)
						.digest("hex"),
					text: body,
				});
			}
			s = e;
		}
	}
	return chunks;
}

/** Content-addressed vector cache: one small binary file per vector hash (sharded). */
class VectorCache {
	readonly #dir: string;
	readonly #dims: number;
	constructor(dir: string, dims: number) {
		this.#dir = dir;
		this.#dims = dims;
	}
	#p(hash: string): string {
		return join(this.#dir, hash.slice(0, 2), `${hash}.f32`);
	}
	async get(hash: string): Promise<Float32Array | undefined> {
		try {
			const b = await fs.readFile(this.#p(hash));
			if (b.byteLength !== this.#dims * 4) return undefined;
			const v = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
			return v.every(Number.isFinite) ? v : undefined;
		} catch {
			return undefined;
		}
	}
	async put(hash: string, v: Float32Array): Promise<void> {
		const p = this.#p(hash);
		await fs.mkdir(join(p, ".."), { recursive: true });
		const tmp = `${p}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await fs.writeFile(tmp, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
			await fs.rename(tmp, p);
		} catch (e: unknown) {
			await fs.rm(tmp, { force: true }).catch(() => undefined);
			throw e;
		}
	}
	/** Evicts the oldest entries beyond `maxBytes`, never one of `keep`. Best-effort. */
	async prune(maxBytes: number, keep: ReadonlySet<string>): Promise<void> {
		const entries: { p: string; size: number; t: number; hash: string }[] = [];
		const shards = await fs.readdir(this.#dir).catch((): string[] => []);
		await pool(shards, 16, async (shard) => {
			const files = await fs.readdir(join(this.#dir, shard)).catch((): string[] => []);
			const stats = await Promise.all(
				files.map(async (f) => {
					const p = join(this.#dir, shard, f);
					const st = await fs.stat(p).catch(() => undefined);
					return st?.isFile() ? { p, size: st.size, t: st.mtimeMs, hash: f.replace(/\..*$/, "") } : undefined;
				}),
			);
			for (const s of stats) if (s) entries.push(s);
		});
		let total = entries.reduce((n, e) => n + e.size, 0);
		if (total <= maxBytes) return;
		entries.sort((a, b) => a.t - b.t);
		const victims: string[] = [];
		for (const e of entries) {
			if (total <= maxBytes) break;
			if (keep.has(e.hash)) continue;
			victims.push(e.p);
			total -= e.size;
		}
		await pool(victims, 32, (p) => fs.rm(p, { force: true }).catch(() => undefined));
	}
}

export type EmbedOptions = {
	readonly apiKey?: string;
	readonly baseUrl?: string;
	readonly model?: string;
	readonly dims?: number;
	readonly signal?: AbortSignal;
	/** Optional daily call quota hook (called once per HTTP batch). */
	readonly consumeCall?: () => void;
	/** Called with each validated batch as it completes (`offset` = index of its first text). */
	readonly onBatch?: (offset: number, vectors: Float32Array[]) => Promise<void>;
};

/** Soft UTC daily call budget for the keyed Gemini Design Review API (embeddings + decisions). */
export class DailyCallBudget {
	readonly #limit: number;
	#used = 0;
	#day = new Date().toISOString().slice(0, 10);

	constructor(limit: number = EMBED_DEFAULTS.geminiDailyCalls) {
		this.#limit = limit;
	}

	consume(n = 1): void {
		const day = new Date().toISOString().slice(0, 10);
		if (day !== this.#day) {
			this.#day = day;
			this.#used = 0;
		}
		if (this.#used + n > this.#limit) {
			throw new Error(`daily Gemini API call limit reached (${this.#limit}/day)`);
		}
		this.#used += n;
	}
}

const EMBED_BATCH_CONCURRENCY = 6;

export async function embed(texts: readonly string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
	const apiKey = opts.apiKey;
	if (!apiKey) throw new Error("GEMINI_API_KEY is not set (needed for the design-check similarity index)");
	const model = opts.model ?? EMBED_DEFAULTS.model;
	const dims = opts.dims ?? EMBED_DEFAULTS.dims;
	const baseUrl = (opts.baseUrl ?? EMBED_DEFAULTS.geminiBaseUrl).replace(/\/+$/, "");
	const url = `${baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents`;

	const batches: { offset: number; input: string[] }[] = [];
	for (let i = 0; i < texts.length;) {
		const input: string[] = [];
		let size = 0;
		while (i + input.length < texts.length && input.length < EMBED_DEFAULTS.requestInputs) {
			const next = texts[i + input.length];
			if (next === undefined) break;
			const sz = bytes(next);
			if (input.length > 0 && size + sz > EMBED_DEFAULTS.requestBytes) break;
			size += sz;
			input.push(next);
		}
		batches.push({ offset: i, input });
		i += input.length;
	}

	const out = Array.from<Float32Array>({ length: texts.length });
	await pool(batches, EMBED_BATCH_CONCURRENCY, async ({ offset, input }) => {
		let attempt = 0;
		let vectors: Float32Array[];
		opts.signal?.throwIfAborted();
		opts.consumeCall?.();
		for (;;) {
			opts.signal?.throwIfAborted();
			const signal = opts.signal
				? AbortSignal.any([opts.signal, AbortSignal.timeout(EMBED_DEFAULTS.requestTimeoutMs)])
				: AbortSignal.timeout(EMBED_DEFAULTS.requestTimeoutMs);
			let res: Response;
			let body: unknown;
			try {
				res = await fetch(url, {
					method: "POST",
					headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
					body: JSON.stringify({
						requests: input.map((text) => ({
							model: `models/${model}`,
							content: { parts: [{ text }] },
							outputDimensionality: dims,
						})),
					}),
					signal,
				});
				body = res.ok ? await res.json() : await res.text();
			} catch (e: unknown) {
				if (opts.signal?.aborted || attempt++ >= 5) throw e;
				await sleep(1000 * 2 ** attempt, opts.signal);
				continue;
			}
			if (res.ok) {
				vectors = validEmbeddings(body, input.length, dims);
				break;
			}
			if ((res.status === 429 || res.status >= 500) && attempt++ < 5) {
				await sleep(1000 * 2 ** attempt, opts.signal);
				continue;
			}
			throw new Error(`gemini embeddings HTTP ${res.status}: ${String(body).slice(0, 300)}`);
		}
		await opts.onBatch?.(offset, vectors);
		for (let k = 0; k < vectors.length; k++) {
			const v = vectors[k];
			if (v) out[offset + k] = v;
		}
	});
	return out;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return delay(ms, undefined, signal ? { signal } : undefined);
}

/** Exactly one finite `dims`-length vector per input, in request order. */
function validEmbeddings(body: unknown, n: number, dims: number): Float32Array[] {
	const parsed = GeminiBatchResponseSchema.safeParse(body);
	if (!parsed.success || parsed.data.embeddings.length !== n) {
		throw new Error(`gemini embeddings: expected ${n} vectors`);
	}
	return parsed.data.embeddings.map((e, i) => {
		if (e.values.length !== dims) throw new Error(`gemini embeddings: vector ${i} is not ${dims} finite numbers`);
		return normalize(Float32Array.from(e.values));
	});
}

export type Snapshot = {
	sha: string;
	model: string;
	dims: number;
	chunkerVersion?: number;
	promptVersion?: number;
	chunks: Omit<Chunk, "text">[];
	matrix: Float32Array;
};

/** Whether `snap` matches the current embedding model, dims, chunker, and prompt versions. */
export function snapshotMatchesConfig(
	snap: Pick<Snapshot, "model" | "dims" | "chunkerVersion" | "promptVersion">,
	cfg: EmbedConfig,
): boolean {
	return (
		snap.model === cfg.model &&
		snap.dims === cfg.dims &&
		snap.chunkerVersion === EMBED_DEFAULTS.chunkerVersion &&
		snap.promptVersion === EMBED_DEFAULTS.promptVersion
	);
}

/** One build per snapshot dir at a time (reviews of two PRs can both find the index missing). */
const buildQueue = new KeyedQueue();

export type BuildSnapshotOptions = {
	readonly cacheDir: string;
	readonly config: EmbedConfig;
	readonly maxFiles?: number;
	readonly signal?: AbortSignal;
	readonly consumeCall?: () => void;
	/** Only build when `sha` is ahead of the current snapshot (checked under the build lock: never roll back). */
	readonly forwardOnly?: (current: string) => Promise<boolean>;
};

/** Build (or incrementally refresh) the snapshot of `sha` from the bare mirror. Returns stats. */
export function buildSnapshot(
	mirror: string,
	sha: string,
	dir: string,
	opts: BuildSnapshotOptions,
): Promise<{ files: number; chunks: number; embedded: number; cached: number; ms: number; truncated: boolean }> {
	return buildQueue.run(dir, async () => {
		const existing = await loadSnapshotMeta(dir).catch(() => undefined);
		const none = { files: 0, chunks: 0, embedded: 0, cached: 0, ms: 0, truncated: false };
		const compatible = existing !== undefined && snapshotMatchesConfig(existing, opts.config);
		// A model/dims/chunker/prompt upgrade forces a rebuild even when `sha` hasn't moved.
		if (compatible && existing.sha === sha) return none;
		if (compatible && existing.sha && opts.forwardOnly && !(await opts.forwardOnly(existing.sha))) return none;
		return buildSnapshotLocked(mirror, sha, dir, opts);
	});
}

async function buildSnapshotLocked(
	mirror: string,
	sha: string,
	dir: string,
	opts: BuildSnapshotOptions,
): Promise<{ files: number; chunks: number; embedded: number; cached: number; ms: number; truncated: boolean }> {
	const t0 = Date.now();
	const { model, dims, maxChunks, cacheMaxBytes } = opts.config;
	const cache = new VectorCache(opts.cacheDir || join(dir, "..", "cache"), dims);
	const files = (await listBlobs(mirror, sha)).filter((b) => isIndexable(b.path)).slice(0, opts.maxFiles ?? 20_000);
	const chunks: Chunk[] = [];
	let truncated = false;
	await readBlobs(
		mirror,
		files.filter((b) => b.size <= 256_000),
		(b, text) => {
			if (chunks.length >= maxChunks) {
				truncated = true;
				return;
			}
			const cs = chunkFile(b.path, text, model, dims);
			if (chunks.length + cs.length > maxChunks) truncated = true;
			chunks.push(...cs.slice(0, maxChunks - chunks.length));
		},
	);
	const matrix = new Float32Array(chunks.length * dims);
	const embedded = await fillVectors(chunks, matrix, 0, cache, opts.config, opts.signal, opts.consumeCall);
	await fs.mkdir(dir, { recursive: true });
	const meta = {
		sha,
		model,
		dims,
		chunkerVersion: EMBED_DEFAULTS.chunkerVersion,
		promptVersion: EMBED_DEFAULTS.promptVersion,
		chunks: chunks.map(({ text: _t, ...c }) => c),
	};
	const tag = `${process.pid}.${randomUUID()}.tmp`;
	const tmpJson = join(dir, `${sha}.json.${tag}`);
	const tmpF32 = join(dir, `${sha}.f32.${tag}`);
	const tmpCur = join(dir, `current.${tag}`);
	try {
		await fs.writeFile(tmpJson, JSON.stringify(meta));
		await fs.writeFile(tmpF32, Buffer.from(matrix.buffer));
		await fs.rename(tmpF32, join(dir, `${sha}.f32`));
		await fs.rename(tmpJson, join(dir, `${sha}.json`));
		await fs.writeFile(tmpCur, sha);
		await fs.rename(tmpCur, join(dir, "current"));
	} catch (e: unknown) {
		await Promise.all([
			fs.rm(tmpJson, { force: true }).catch(() => undefined),
			fs.rm(tmpF32, { force: true }).catch(() => undefined),
			fs.rm(tmpCur, { force: true }).catch(() => undefined),
		]);
		throw e;
	}
	// keep the 2 newest snapshots
	const snaps = (
		await Promise.all(
			(await fs.readdir(dir))
				.filter((f) => f.endsWith(".json"))
				.map((f) => f.slice(0, -5))
				.filter((s) => s !== sha)
				.map(async (s) => ({ s, t: (await fs.stat(join(dir, `${s}.json`)).catch(() => undefined))?.mtimeMs ?? 0 })),
		)
	)
		.sort((a, b) => a.t - b.t)
		.map((x) => x.s);
	for (const old of snaps.slice(0, Math.max(0, snaps.length - 1))) {
		await fs.rm(join(dir, `${old}.json`), { force: true });
		await fs.rm(join(dir, `${old}.f32`), { force: true });
	}
	if (embedded > 0) await cache.prune(cacheMaxBytes, new Set(chunks.map((c) => c.hash))).catch(() => undefined);
	return {
		files: files.length,
		chunks: chunks.length,
		embedded,
		cached: chunks.length - embedded,
		ms: Date.now() - t0,
		truncated,
	};
}

async function fillVectors(
	chunks: readonly Chunk[],
	matrix: Float32Array,
	row0: number,
	cache: VectorCache,
	config: EmbedConfig,
	signal: AbortSignal | undefined,
	consumeCall: (() => void) | undefined,
): Promise<number> {
	const { model, dims, apiKey, baseUrl } = config;
	const missing: number[] = [];
	for (let i = 0; i < chunks.length; i += 256) {
		const got = await Promise.all(chunks.slice(i, i + 256).map((c) => cache.get(c.hash)));
		got.forEach((v, k) => {
			if (v) matrix.set(normalize(v), (row0 + i + k) * dims);
			else missing.push(i + k);
		});
	}
	if (missing.length)
		await embed(
			missing.map((idx) => docEmbedText(must(chunks[idx], `missing chunk at ${idx}`))),
			{
				...(apiKey ? { apiKey } : {}),
				baseUrl,
				model,
				dims,
				...(signal ? { signal } : {}),
				...(consumeCall ? { consumeCall } : {}),
				onBatch: async (offset, vectors) => {
					await Promise.all(
						vectors.map(async (v, k) => {
							const idx = must(missing[offset + k], `missing index at ${offset + k}`);
							const chunk = must(chunks[idx], `missing chunk at ${idx}`);
							matrix.set(normalize(v), (row0 + idx) * dims);
							await cache.put(chunk.hash, v);
						}),
					);
				},
			},
		);
	return missing.length;
}

export type Overlay = {
	readonly base: Snapshot;
	readonly hidden: ReadonlySet<string>;
	readonly layer: Snapshot;
};
export type SearchIndex = Snapshot | Overlay;

const LAYER_MAX_FILES = 5000;

/**
 * The shared snapshot in `dir` as a review at `head` should see it: the default branch plus what the PR changed
 * since it branched off, and nothing the PR deleted.
 */
export async function snapshotAt(
	dir: string,
	mirror: string,
	head: string,
	opts: {
		readonly cacheDir: string;
		readonly config: EmbedConfig;
		readonly signal?: AbortSignal;
		readonly consumeCall?: () => void;
	},
): Promise<SearchIndex | undefined> {
	const base = await loadSnapshot(dir);
	if (!base) return undefined;
	const { model, dims, maxChunks } = opts.config;
	if (base.sha === head || !snapshotMatchesConfig(base, opts.config)) return base;
	const fork = (await git(mirror, ["merge-base", base.sha, head])).trim();
	const hidden = new Set(
		(await git(mirror, ["diff", "--name-only", "--no-renames", "-z", fork, head])).split("\0").filter(Boolean),
	);
	if (hidden.size === 0) return base;
	const files = (await listBlobs(mirror, head))
		.filter((b) => hidden.has(b.path) && isIndexable(b.path) && b.size <= 256_000)
		.slice(0, LAYER_MAX_FILES);
	const chunks: Chunk[] = [];
	await readBlobs(mirror, files, (b, text) => {
		if (chunks.length < maxChunks)
			chunks.push(...chunkFile(b.path, text, model, dims).slice(0, maxChunks - chunks.length));
	});
	const matrix = new Float32Array(chunks.length * dims);
	await fillVectors(
		chunks,
		matrix,
		0,
		new VectorCache(opts.cacheDir, dims),
		opts.config,
		opts.signal,
		opts.consumeCall,
	);
	return {
		base,
		hidden,
		layer: {
			sha: head,
			model,
			dims,
			chunkerVersion: EMBED_DEFAULTS.chunkerVersion,
			promptVersion: EMBED_DEFAULTS.promptVersion,
			chunks: chunks.map(({ text: _t, ...c }) => c),
			matrix,
		},
	};
}

/** Lightweight header check (reads only `current` + `<sha>.json`, avoiding loading the `.f32` matrix). */
export async function loadSnapshotMeta(
	dir: string,
): Promise<Pick<Snapshot, "sha" | "model" | "dims" | "chunkerVersion" | "promptVersion"> | undefined> {
	for (let attempt = 0; ; attempt++) {
		if (!existsSync(join(dir, "current"))) return undefined;
		const sha = (await fs.readFile(join(dir, "current"), "utf8")).trim();
		if (!sha) return undefined;
		try {
			const raw: unknown = JSON.parse(await fs.readFile(join(dir, `${sha}.json`), "utf8"));
			const meta = SnapshotMetaSchema.parse(raw);
			return {
				sha: meta.sha,
				model: meta.model,
				dims: meta.dims,
				...(meta.chunkerVersion !== undefined ? { chunkerVersion: meta.chunkerVersion } : {}),
				...(meta.promptVersion !== undefined ? { promptVersion: meta.promptVersion } : {}),
			};
		} catch (e: unknown) {
			if (attempt >= 1 || errorCode(e) !== "ENOENT") throw e;
		}
	}
}

export async function loadSnapshot(dir: string): Promise<Snapshot | undefined> {
	for (let attempt = 0; ; attempt++) {
		if (!existsSync(join(dir, "current"))) return undefined;
		const sha = (await fs.readFile(join(dir, "current"), "utf8")).trim();
		if (!sha) return undefined;
		try {
			const raw: unknown = JSON.parse(await fs.readFile(join(dir, `${sha}.json`), "utf8"));
			const meta = SnapshotMetaSchema.parse(raw);
			const b = await fs.readFile(join(dir, `${sha}.f32`));
			const matrix = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
			const expected = meta.chunks.length * meta.dims;
			if (b.byteLength % 4 !== 0 || matrix.length !== expected)
				throw new Error(`snapshot ${sha}.f32 size mismatch: got ${matrix.length} floats, expected ${expected}`);
			return {
				sha: meta.sha,
				model: meta.model,
				dims: meta.dims,
				...(meta.chunkerVersion !== undefined ? { chunkerVersion: meta.chunkerVersion } : {}),
				...(meta.promptVersion !== undefined ? { promptVersion: meta.promptVersion } : {}),
				chunks: meta.chunks,
				matrix,
			};
		} catch (e: unknown) {
			if (attempt >= 1 || errorCode(e) !== "ENOENT") throw e;
		}
	}
}

function normalize(v: Float32Array): Float32Array {
	let n = 0;
	for (const x of v) n += x * x;
	n = Math.sqrt(n) || 1;
	return v.map((x) => x / n);
}

export type SearchQuery = {
	sentence: string;
	self?: { path: string; start: number; end: number } | undefined;
};

export function* indexRows(
	index: SearchIndex,
): Generator<{ chunk: Omit<Chunk, "text">; sha: string; matrix: Float32Array; at: number }> {
	const segments =
		"base" in index ? [{ snap: index.base, hidden: index.hidden }, { snap: index.layer }] : [{ snap: index }];
	for (const { snap, hidden } of segments as { snap: Snapshot; hidden?: ReadonlySet<string> }[])
		for (const [i, chunk] of snap.chunks.entries())
			if (!hidden?.has(chunk.path)) yield { chunk, sha: snap.sha, matrix: snap.matrix, at: i * snap.dims };
}

export type SearchHit = { file: string; start: number; end: number; p: number; sha: string };

/** Top-k chunks by cosine similarity to each query sentence, minus that query's own range. */
export async function search(
	index: SearchIndex,
	queries: readonly (string | SearchQuery)[],
	topk: number,
	opts: { readonly config: EmbedConfig; readonly signal?: AbortSignal; readonly consumeCall?: () => void },
): Promise<SearchHit[][]> {
	const { model, dims, apiKey, baseUrl } = opts.config;
	const built = "base" in index ? index.base : index;
	if (!snapshotMatchesConfig(built, opts.config))
		throw new Error(`index built with ${built.model}/${built.dims}; current ${model}/${dims}: rebuild`);
	const qs = await embed(
		queries.map((q) => queryEmbedText(typeof q === "string" ? q : q.sentence)),
		{
			...(apiKey ? { apiKey } : {}),
			baseUrl,
			model,
			dims,
			...(opts.signal ? { signal: opts.signal } : {}),
			...(opts.consumeCall ? { consumeCall: opts.consumeCall } : {}),
		},
	);
	const D = dims;
	const results: SearchHit[][] = [];
	for (const [qi, q] of qs.entries()) {
		const qq = queries[qi];
		const self = qq === undefined || typeof qq === "string" ? undefined : qq.self;
		const top: { c: Omit<Chunk, "text">; sha: string; s: number }[] = [];
		for (const { chunk: c, sha, matrix, at: o } of indexRows(index)) {
			let s = 0;
			for (let d = 0; d < D; d++) s += (q[d] ?? 0) * (matrix[o + d] ?? 0);
			const worst = top.at(-1);
			if (top.length >= topk && worst && s <= worst.s) continue;
			if (self && self.path === c.path && c.start <= self.end && self.start <= c.end) continue;
			let at = top.length;
			while (at > 0) {
				const prev = top[at - 1];
				if (!prev || prev.s >= s) break;
				at--;
			}
			top.splice(at, 0, { c, sha, s });
			if (top.length > topk) top.pop();
		}
		results.push(top.map(({ c, sha, s }) => ({ file: c.path, start: c.start, end: c.end, p: +s.toFixed(4), sha })));
		await new Promise((r) => setImmediate(r));
	}
	return results;
}

export type OverlayNeighborGroup = {
	readonly source: { file: string; start: number; end: number; sha: string };
	readonly hits: SearchHit[];
};

/**
 * Channel A host reuse retrieval: compare already-embedded vectors of changed chunks in `changedPaths`
 * against the full PR-head index (zero extra embedding calls).
 *
 * Scoped strictly to `changedPaths` (avoiding stacked-PR contamination from `overlay.hidden`), filtered by
 * `filterQuery`, floored at `minSim`, and capped with per-directory diversity so downstream Gemini Decisions
 * screening stays bounded well under daily quotas.
 */
export async function searchOverlayNeighbors(
	index: SearchIndex,
	opts: {
		readonly changedPaths: ReadonlySet<string>;
		readonly filterQuery?: (chunk: Omit<Chunk, "text">) => boolean;
		readonly topk?: number;
		readonly minSim?: number;
		readonly maxQueries?: number;
		readonly maxPerDir?: number;
	},
): Promise<OverlayNeighborGroup[]> {
	const dims = "base" in index ? index.layer.dims : index.dims;
	const topk = opts.topk ?? 8;
	const minSim = opts.minSim ?? 0.72;
	const maxQueries = opts.maxQueries ?? 40;
	const maxPerDir = opts.maxPerDir ?? 6;

	// Materialize index rows once for fast linear scan
	const allRows = [...indexRows(index)];
	const queryRows = allRows.filter(
		(r) => opts.changedPaths.has(r.chunk.path) && (opts.filterQuery ? opts.filterQuery(r.chunk) : true),
	);
	if (queryRows.length === 0) return [];

	const rawGroups: OverlayNeighborGroup[] = [];
	for (const q of queryRows) {
		const qMat = q.matrix;
		const qOff = q.at;
		const top: { c: Omit<Chunk, "text">; sha: string; s: number }[] = [];
		for (const cand of allRows) {
			// Cross-file reuse only: same-file chunks (adjacent slices of one class/function) aren't cross-file duplication
			if (cand.chunk.path === q.chunk.path) continue;
			const cMat = cand.matrix;
			const cOff = cand.at;
			let s = 0;
			for (let d = 0; d < dims; d++) s += (qMat[qOff + d] ?? 0) * (cMat[cOff + d] ?? 0);
			if (s < minSim) continue;
			const worst = top.at(-1);
			if (top.length >= topk && worst && s <= worst.s) continue;
			let at = top.length;
			while (at > 0) {
				const prev = top[at - 1];
				if (!prev || prev.s >= s) break;
				at--;
			}
			top.splice(at, 0, { c: cand.chunk, sha: cand.sha, s });
			if (top.length > topk) top.pop();
		}
		if (top.length > 0) {
			rawGroups.push({
				source: { file: q.chunk.path, start: q.chunk.start, end: q.chunk.end, sha: q.sha },
				hits: top.map(({ c, sha, s }) => ({ file: c.path, start: c.start, end: c.end, p: +s.toFixed(4), sha })),
			});
		}
		await new Promise((r) => setImmediate(r));
	}

	// Highest-similarity candidates first, enforcing per-directory diversity and hard screening cap
	rawGroups.sort((a, b) => (b.hits[0]?.p ?? 0) - (a.hits[0]?.p ?? 0));
	const byDir = new Map<string, number>();
	const selected: OverlayNeighborGroup[] = [];
	for (const g of rawGroups) {
		if (selected.length >= maxQueries) break;
		const slash = g.source.file.lastIndexOf("/");
		const dir = slash < 0 ? "." : g.source.file.slice(0, slash);
		const count = byDir.get(dir) ?? 0;
		if (count >= maxPerDir) continue;
		byDir.set(dir, count + 1);
		selected.push(g);
	}
	return selected;
}
