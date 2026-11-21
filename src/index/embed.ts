/**
 * Similarity index for the design check's reuse sweep (decided in M0: OpenAI embeddings, no ck).
 *
 *   chunk: symbol-ish blocks of source files (top-level function/class/const blocks via a light indentation
 *          scanner, fixed windows as fallback); imports/banners dropped.
 *   embed: OpenAI text-embedding-3-large, dimensions 1024, batched; every vector cached by
 *          sha256(model + text) in a content-addressed cache, so unchanged code is never re-embedded.
 *   store: per repo snapshot `<dir>/<sha>.json` (chunk metadata) + `<sha>.f32` (matrix), atomic `current` pointer.
 *   search: brute-force cosine top-k in memory.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { listBlobs, readBlobs } from "./blobs.ts";

export const EMBED_MODEL = process.env.BB_EMBED_MODEL ?? "text-embedding-3-large";
export const EMBED_DIMS = Number(process.env.BB_EMBED_DIMS ?? 1024);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rb|rs|vue|svelte)$/;
const SKIP =
	/(^|\/)(node_modules|dist|build|vendor|\.next|coverage|__generated__|generated|migrations)\/|\.min\.js$|\.d\.ts$|(^|\/)(package-lock|pnpm-lock|yarn)\b/;

export type Chunk = { path: string; start: number; end: number; hash: string; text: string };

export function isIndexable(path: string): boolean {
	return SOURCE.test(path) && !SKIP.test(path);
}

const BOILER = /^\s*(import\s|from\s+\S+\s+import|export\s+\*\s+from|package\s|#!|\/\/|#\s|\/\*|\*)/;
const CHUNK_LINES = 120;
/** UTF-8 bytes per embedded input (path line included): bytes bound tokens, so this stays under the per-input limit. */
const CHUNK_BYTES = 6000;
/** Bytes per embeddings request: well under the API's 300k-token request limit. */
const REQUEST_BYTES = 250_000;
const REQUEST_INPUTS = 96;
const REQUEST_TIMEOUT_MS = 60_000;
/** Matrix budget: chunks beyond it are not indexed (100k chunks × 1024 dims × 4 bytes ≈ 400 MiB). */
const MAX_CHUNKS = Number(process.env.BB_INDEX_MAX_CHUNKS ?? 100_000);
/** Shared vector cache budget; the oldest entries not used by the snapshot just built are evicted beyond it. */
const CACHE_MAX_BYTES = Number(process.env.BB_EMBED_CACHE_MAX_BYTES ?? 2 * 1024 ** 3);

const bytes = (t: string) => Buffer.byteLength(t, "utf8");

/** The exact text embedded for a chunk. */
const embedText = (c: { path: string; text: string }) => `${c.path}\n${c.text}`;

/**
 * Split a file into symbol-sized chunks: start a chunk at each top-level declaration; a declaration longer than
 * CHUNK_LINES lines or CHUNK_BYTES bytes continues in further chunks, so nothing is dropped and every chunk's line range
 * is exactly the text embedded for it.
 */
export function chunkFile(path: string, text: string): Chunk[] {
	const lines = text.split("\n");
	const starts: number[] = [];
	const decl =
		/^(export\s+)?(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum|def|func|struct)\b|^(export\s+)?[A-Za-z_$][\w$]*\s*[:=]\s*(async\s*)?\(|^@\w+|^(pub\s+)?(fn|impl|struct|trait)\b/;
	for (let i = 0; i < lines.length; i++) if (decl.test(lines[i]!)) starts.push(i);
	if (starts.length === 0) for (let i = 0; i < lines.length; i += 80) starts.push(i);
	const budget = CHUNK_BYTES - bytes(path) - 1;
	const chunks: Chunk[] = [];
	for (let k = 0; k < starts.length; k++) {
		let s = starts[k]!;
		const stop = k + 1 < starts.length ? starts[k + 1]! : lines.length;
		while (s < stop && (lines[s]!.trim() === "" || BOILER.test(lines[s]!))) s++;
		while (s < stop) {
			let e = s;
			let used = 0;
			while (e < stop && e - s < CHUNK_LINES && (e === s || used + bytes(lines[e]!) + 1 <= budget)) {
				used += bytes(lines[e]!) + 1;
				e++;
			}
			let body = lines.slice(s, e).join("\n");
			while (bytes(body) > budget) body = body.slice(0, Math.floor(body.length * 0.9)); // one very long line
			body = body.trimEnd();
			const t = embedText({ path, text: body });
			if (body.trim().length >= 40)
				chunks.push({
					path,
					start: s + 1,
					end: e,
					hash: createHash("sha256").update(`${EMBED_MODEL}:${EMBED_DIMS}\n${t}`).digest("hex"),
					text: body,
				});
			s = e;
		}
	}
	return chunks;
}

/** Content-addressed vector cache: one small binary file per vector hash (sharded). */
class VectorCache {
	readonly #dir: string;
	constructor(dir: string) {
		this.#dir = dir;
	}
	#p(hash: string): string {
		return join(this.#dir, hash.slice(0, 2), `${hash}.f32`);
	}
	async get(hash: string): Promise<Float32Array | undefined> {
		try {
			const b = await fs.readFile(this.#p(hash));
			if (b.byteLength !== EMBED_DIMS * 4) return undefined;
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
		await fs.writeFile(tmp, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
		await fs.rename(tmp, p);
	}
	/** Evicts the oldest entries beyond `maxBytes`, never one of `keep`. Best-effort. */
	async prune(maxBytes: number, keep: ReadonlySet<string>): Promise<void> {
		const entries: { p: string; size: number; t: number; hash: string }[] = [];
		for (const shard of await fs.readdir(this.#dir).catch(() => [] as string[]))
			for (const f of await fs.readdir(join(this.#dir, shard)).catch(() => [] as string[])) {
				const p = join(this.#dir, shard, f);
				const st = await fs.stat(p).catch(() => undefined);
				if (st?.isFile()) entries.push({ p, size: st.size, t: st.mtimeMs, hash: f.replace(/\..*$/, "") });
			}
		let total = entries.reduce((n, e) => n + e.size, 0);
		entries.sort((a, b) => a.t - b.t);
		for (const e of entries) {
			if (total <= maxBytes) break;
			if (keep.has(e.hash)) continue;
			await fs.rm(e.p, { force: true }).catch(() => undefined);
			total -= e.size;
		}
	}
}

export type EmbedOptions = {
	apiKey?: string | undefined;
	signal?: AbortSignal | undefined;
	/** Called with each validated batch as it completes (`offset` = index of its first text). */
	onBatch?: (offset: number, vectors: Float32Array[]) => Promise<void>;
};

export async function embed(texts: readonly string[], opts: EmbedOptions = {}): Promise<Float32Array[]> {
	const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
	if (!apiKey) throw new Error("OPENAI_API_KEY is not set (needed for the design-check similarity index)");
	const out: Float32Array[] = [];
	for (let i = 0; i < texts.length; ) {
		const input: string[] = [];
		let size = 0;
		while (
			i + input.length < texts.length &&
			input.length < REQUEST_INPUTS &&
			(input.length === 0 || size + bytes(texts[i + input.length]!) <= REQUEST_BYTES)
		) {
			size += bytes(texts[i + input.length]!);
			input.push(texts[i + input.length]!);
		}
		let attempt = 0;
		let vectors: Float32Array[];
		for (;;) {
			opts.signal?.throwIfAborted();
			const signal = opts.signal
				? AbortSignal.any([opts.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
				: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
			let res: Response;
			let body: unknown;
			try {
				res = await fetch("https://api.openai.com/v1/embeddings", {
					method: "POST",
					headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
					body: JSON.stringify({ model: EMBED_MODEL, input, dimensions: EMBED_DIMS }),
					signal,
				});
				body = res.ok ? await res.json() : await res.text();
			} catch (e) {
				if (opts.signal?.aborted || attempt++ >= 5) throw e;
				await sleep(1000 * 2 ** attempt, opts.signal);
				continue;
			}
			if (res.ok) {
				vectors = validEmbeddings(body, input.length);
				break;
			}
			if ((res.status === 429 || res.status >= 500) && attempt++ < 5) {
				await sleep(1000 * 2 ** attempt, opts.signal);
				continue;
			}
			throw new Error(`embeddings HTTP ${res.status}: ${String(body).slice(0, 300)}`);
		}
		await opts.onBatch?.(i, vectors);
		out.push(...vectors);
		i += input.length;
	}
	return out;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(signal.reason);
			},
			{ once: true },
		);
	});
}

/** Exactly one finite EMBED_DIMS vector per input, by index. */
function validEmbeddings(body: unknown, n: number): Float32Array[] {
	const data = (body as { data?: unknown })?.data;
	if (!Array.isArray(data) || data.length !== n) throw new Error(`embeddings: expected ${n} vectors`);
	const out: (Float32Array | undefined)[] = new Array(n);
	for (const d of data as { index?: unknown; embedding?: unknown }[]) {
		const i = d?.index;
		const e = d?.embedding;
		if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= n || out[i])
			throw new Error("embeddings: missing or duplicate index");
		if (!Array.isArray(e) || e.length !== EMBED_DIMS || !e.every((x) => typeof x === "number" && Number.isFinite(x)))
			throw new Error(`embeddings: vector ${i} is not ${EMBED_DIMS} finite numbers`);
		out[i] = Float32Array.from(e as number[]);
	}
	return out as Float32Array[];
}

export type Snapshot = {
	sha: string;
	model: string;
	dims: number;
	chunks: Omit<Chunk, "text">[];
	matrix: Float32Array;
};

/** One build per snapshot dir at a time (reviews of two PRs can both find the index missing). */
const building = new Map<string, Promise<unknown>>();

/** Build (or incrementally refresh) the snapshot of `sha` from the bare mirror. Returns stats. */
export async function buildSnapshot(
	mirror: string,
	sha: string,
	dir: string,
	opts: {
		cacheDir: string;
		maxFiles?: number;
		signal?: AbortSignal;
		/** Only build when `sha` is ahead of the current snapshot (checked under the build lock: never roll back). */
		forwardOnly?: (current: string) => Promise<boolean>;
	} = { cacheDir: "" },
): Promise<{ files: number; chunks: number; embedded: number; cached: number; ms: number; truncated: boolean }> {
	for (let prev = building.get(dir); prev; prev = building.get(dir)) await prev.catch(() => undefined);
	const run = (async () => {
		const current = (await fs.readFile(join(dir, "current"), "utf8").catch(() => "")).trim();
		const none = { files: 0, chunks: 0, embedded: 0, cached: 0, ms: 0, truncated: false };
		if (current === sha) return none;
		if (current && opts.forwardOnly && !(await opts.forwardOnly(current))) return none;
		return buildSnapshotLocked(mirror, sha, dir, opts);
	})();
	building.set(dir, run);
	try {
		return await run;
	} finally {
		if (building.get(dir) === run) building.delete(dir);
	}
}

async function buildSnapshotLocked(
	mirror: string,
	sha: string,
	dir: string,
	opts: { cacheDir: string; maxFiles?: number; signal?: AbortSignal },
): Promise<{ files: number; chunks: number; embedded: number; cached: number; ms: number; truncated: boolean }> {
	const t0 = Date.now();
	const cache = new VectorCache(opts.cacheDir || join(dir, "..", "cache"));
	const files = (await listBlobs(mirror, sha)).filter((b) => isIndexable(b.path)).slice(0, opts.maxFiles ?? 20_000);
	const chunks: Chunk[] = [];
	let truncated = false;
	await readBlobs(
		mirror,
		files.filter((b) => b.size <= 400_000),
		(b, text) => {
			if (chunks.length >= MAX_CHUNKS) {
				truncated = true;
				return;
			}
			const cs = chunkFile(b.path, text);
			if (chunks.length + cs.length > MAX_CHUNKS) truncated = true;
			chunks.push(...cs.slice(0, MAX_CHUNKS - chunks.length));
		},
	);
	const matrix = new Float32Array(chunks.length * EMBED_DIMS);
	const missing: number[] = [];
	for (let i = 0; i < chunks.length; i += 256) {
		const got = await Promise.all(chunks.slice(i, i + 256).map((c) => cache.get(c.hash)));
		got.forEach((v, k) => {
			if (v) matrix.set(normalize(v), (i + k) * EMBED_DIMS);
			else missing.push(i + k);
		});
	}
	if (missing.length)
		await embed(
			missing.map((i) => embedText(chunks[i]!)),
			{
				signal: opts.signal,
				// cache each batch as it lands, so a later failure does not throw away what was already paid for
				onBatch: async (offset, vectors) => {
					for (const [k, v] of vectors.entries()) {
						const i = missing[offset + k]!;
						matrix.set(normalize(v), i * EMBED_DIMS);
						await cache.put(chunks[i]!.hash, v);
					}
				},
			},
		);
	await fs.mkdir(dir, { recursive: true });
	const meta = { sha, model: EMBED_MODEL, dims: EMBED_DIMS, chunks: chunks.map(({ text: _t, ...c }) => c) };
	const tag = `${process.pid}.${randomUUID()}.tmp`;
	await fs.writeFile(join(dir, `${sha}.json.${tag}`), JSON.stringify(meta));
	await fs.writeFile(join(dir, `${sha}.f32.${tag}`), Buffer.from(matrix.buffer));
	await fs.rename(join(dir, `${sha}.f32.${tag}`), join(dir, `${sha}.f32`));
	await fs.rename(join(dir, `${sha}.json.${tag}`), join(dir, `${sha}.json`));
	await fs.writeFile(join(dir, `current.${tag}`), sha);
	await fs.rename(join(dir, `current.${tag}`), join(dir, "current"));
	// keep the 2 newest snapshots
	const snaps = (await fs.readdir(dir))
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -5))
		.filter((s) => s !== sha);
	for (const old of snaps.slice(0, Math.max(0, snaps.length - 1))) {
		await fs.rm(join(dir, `${old}.json`), { force: true });
		await fs.rm(join(dir, `${old}.f32`), { force: true });
	}
	await cache.prune(CACHE_MAX_BYTES, new Set(chunks.map((c) => c.hash))).catch(() => undefined);
	return {
		files: files.length,
		chunks: chunks.length,
		embedded: missing.length,
		cached: chunks.length - missing.length,
		ms: Date.now() - t0,
		truncated,
	};
}

export async function loadSnapshot(dir: string): Promise<Snapshot | undefined> {
	// a concurrent build can prune the generation `current` named between the two reads: re-read the pointer once
	for (let attempt = 0; ; attempt++) {
		if (!existsSync(join(dir, "current"))) return undefined;
		const sha = (await fs.readFile(join(dir, "current"), "utf8")).trim();
		try {
			const meta = JSON.parse(await fs.readFile(join(dir, `${sha}.json`), "utf8")) as Omit<Snapshot, "matrix">;
			const b = await fs.readFile(join(dir, `${sha}.f32`));
			return { ...meta, matrix: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) };
		} catch (e) {
			if (attempt >= 1 || (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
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
	/** The query's own range (the new symbol), removed from its results only. */
	self?: { path: string; start: number; end: number } | undefined;
};

/** Top-k chunks by cosine similarity to each query sentence, minus that query's own range. */
export async function search(
	snap: Snapshot,
	queries: readonly (string | SearchQuery)[],
	topk = 15,
	opts: { signal?: AbortSignal } = {},
): Promise<{ file: string; start: number; end: number; p: number }[][]> {
	if (snap.model !== EMBED_MODEL || snap.dims !== EMBED_DIMS)
		throw new Error(`index built with ${snap.model}/${snap.dims}; current ${EMBED_MODEL}/${EMBED_DIMS}: rebuild`);
	const qs = (
		await embed(
			queries.map((q) => (typeof q === "string" ? q : q.sentence)),
			{ signal: opts.signal },
		)
	).map(normalize);
	const D = snap.dims;
	const n = snap.chunks.length;
	const results: { file: string; start: number; end: number; p: number }[][] = [];
	for (const [qi, q] of qs.entries()) {
		const qq = queries[qi]!;
		const self = typeof qq === "string" ? undefined : qq.self;
		// bounded top-k (sorted descending) instead of sorting every chunk
		const top: { i: number; s: number }[] = [];
		for (let i = 0; i < n; i++) {
			let s = 0;
			const o = i * D;
			for (let d = 0; d < D; d++) s += q[d]! * snap.matrix[o + d]!;
			if (top.length >= topk && s <= top[top.length - 1]!.s) continue;
			const c = snap.chunks[i]!;
			if (self && self.path === c.path && c.start <= self.end && self.start <= c.end) continue;
			let at = top.length;
			while (at > 0 && top[at - 1]!.s < s) at--;
			top.splice(at, 0, { i, s });
			if (top.length > topk) top.pop();
		}
		results.push(
			top.map(({ i, s }) => {
				const c = snap.chunks[i]!;
				return { file: c.path, start: c.start, end: c.end, p: +s.toFixed(4) };
			}),
		);
		await new Promise((r) => setImmediate(r)); // let other reviews run between queries
	}
	return results;
}
