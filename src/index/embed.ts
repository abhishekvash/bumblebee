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
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { git } from "../git/workspace.ts";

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

/** Split a file into symbol-sized chunks: start a chunk at each top-level declaration, cap at 120 lines. */
export function chunkFile(path: string, text: string): Chunk[] {
	const lines = text.split("\n");
	const starts: number[] = [];
	const decl =
		/^(export\s+)?(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum|def|func|struct)\b|^(export\s+)?[A-Za-z_$][\w$]*\s*[:=]\s*(async\s*)?\(|^@\w+|^(pub\s+)?(fn|impl|struct|trait)\b/;
	for (let i = 0; i < lines.length; i++) if (decl.test(lines[i]!)) starts.push(i);
	if (starts.length === 0) for (let i = 0; i < lines.length; i += 80) starts.push(i);
	const chunks: Chunk[] = [];
	for (let k = 0; k < starts.length; k++) {
		let s = starts[k]!;
		const e = Math.min(k + 1 < starts.length ? starts[k + 1]! : lines.length, s + 120);
		while (s < e && (lines[s]!.trim() === "" || BOILER.test(lines[s]!))) s++;
		const body = lines.slice(s, e).join("\n").trim();
		if (body.length < 40) continue;
		const t = `${path}\n${body}`.slice(0, 6000);
		chunks.push({
			path,
			start: s + 1,
			end: e,
			hash: createHash("sha256").update(`${EMBED_MODEL}:${EMBED_DIMS}\n${t}`).digest("hex"),
			text: body,
		});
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
			return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
		} catch {
			return undefined;
		}
	}
	async put(hash: string, v: Float32Array): Promise<void> {
		const p = this.#p(hash);
		await fs.mkdir(join(p, ".."), { recursive: true });
		await fs.writeFile(p, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
	}
}

export async function embed(texts: readonly string[], apiKey = process.env.OPENAI_API_KEY): Promise<Float32Array[]> {
	if (!apiKey) throw new Error("OPENAI_API_KEY is not set (needed for the design-check similarity index)");
	const out: Float32Array[] = [];
	const BATCH = 96;
	for (let i = 0; i < texts.length; i += BATCH) {
		const input = texts.slice(i, i + BATCH);
		let attempt = 0;
		for (;;) {
			const res = await fetch("https://api.openai.com/v1/embeddings", {
				method: "POST",
				headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
				body: JSON.stringify({ model: EMBED_MODEL, input, dimensions: EMBED_DIMS }),
			});
			if (res.ok) {
				const j = (await res.json()) as { data: { index: number; embedding: number[] }[] };
				for (const d of j.data.sort((a, b) => a.index - b.index)) out.push(Float32Array.from(d.embedding));
				break;
			}
			if ((res.status === 429 || res.status >= 500) && attempt++ < 5) {
				await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
				continue;
			}
			throw new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
		}
	}
	return out;
}

export type Snapshot = {
	sha: string;
	model: string;
	dims: number;
	chunks: Omit<Chunk, "text">[];
	matrix: Float32Array;
};

/** Build (or incrementally refresh) the snapshot of `sha` from the bare mirror. Returns stats. */
export async function buildSnapshot(
	mirror: string,
	sha: string,
	dir: string,
	opts: { cacheDir: string; maxFiles?: number } = { cacheDir: "" },
): Promise<{ files: number; chunks: number; embedded: number; cached: number; ms: number }> {
	const t0 = Date.now();
	const cache = new VectorCache(opts.cacheDir || join(dir, "..", "cache"));
	const files = (await git(mirror, ["ls-tree", "-r", "--name-only", sha]))
		.split("\n")
		.filter(isIndexable)
		.slice(0, opts.maxFiles ?? 20_000);
	const chunks: Chunk[] = [];
	for (const f of files) {
		const text = await git(mirror, ["show", `${sha}:${f}`]).catch(() => "");
		if (text.length > 400_000) continue;
		chunks.push(...chunkFile(f, text));
	}
	const vectors: (Float32Array | undefined)[] = await Promise.all(chunks.map((c) => cache.get(c.hash)));
	const missing = chunks.map((c, i) => (vectors[i] ? -1 : i)).filter((i) => i >= 0);
	const fresh = missing.length
		? await embed(missing.map((i) => `${chunks[i]!.path}\n${chunks[i]!.text}`.slice(0, 6000)))
		: [];
	for (const [k, i] of missing.entries()) {
		vectors[i] = fresh[k]!;
		await cache.put(chunks[i]!.hash, fresh[k]!);
	}
	const matrix = new Float32Array(chunks.length * EMBED_DIMS);
	vectors.forEach((v, i) => matrix.set(normalize(v!), i * EMBED_DIMS));
	await fs.mkdir(dir, { recursive: true });
	const meta = { sha, model: EMBED_MODEL, dims: EMBED_DIMS, chunks: chunks.map(({ text: _t, ...c }) => c) };
	await fs.writeFile(join(dir, `${sha}.json.tmp`), JSON.stringify(meta));
	await fs.writeFile(join(dir, `${sha}.f32.tmp`), Buffer.from(matrix.buffer));
	await fs.rename(join(dir, `${sha}.json.tmp`), join(dir, `${sha}.json`));
	await fs.rename(join(dir, `${sha}.f32.tmp`), join(dir, `${sha}.f32`));
	await fs.writeFile(join(dir, "current.tmp"), sha);
	await fs.rename(join(dir, "current.tmp"), join(dir, "current"));
	// keep the 2 newest snapshots
	const snaps = (await fs.readdir(dir))
		.filter((f) => f.endsWith(".json"))
		.map((f) => f.slice(0, -5))
		.filter((s) => s !== sha);
	for (const old of snaps.slice(0, Math.max(0, snaps.length - 1))) {
		await fs.rm(join(dir, `${old}.json`), { force: true });
		await fs.rm(join(dir, `${old}.f32`), { force: true });
	}
	return {
		files: files.length,
		chunks: chunks.length,
		embedded: missing.length,
		cached: chunks.length - missing.length,
		ms: Date.now() - t0,
	};
}

export async function loadSnapshot(dir: string): Promise<Snapshot | undefined> {
	if (!existsSync(join(dir, "current"))) return undefined;
	const sha = (await fs.readFile(join(dir, "current"), "utf8")).trim();
	const meta = JSON.parse(await fs.readFile(join(dir, `${sha}.json`), "utf8")) as Omit<Snapshot, "matrix">;
	const b = await fs.readFile(join(dir, `${sha}.f32`));
	return { ...meta, matrix: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) };
}

function normalize(v: Float32Array): Float32Array {
	let n = 0;
	for (const x of v) n += x * x;
	n = Math.sqrt(n) || 1;
	return v.map((x) => x / n);
}

/** Top-k chunks by cosine similarity to each query sentence. Excludes exact self ranges. */
export async function search(
	snap: Snapshot,
	sentences: readonly string[],
	topk = 15,
	exclude: { path: string; start: number; end: number }[] = [],
): Promise<{ file: string; start: number; end: number; p: number }[][]> {
	if (snap.model !== EMBED_MODEL || snap.dims !== EMBED_DIMS)
		throw new Error(`index built with ${snap.model}/${snap.dims}; current ${EMBED_MODEL}/${EMBED_DIMS}: rebuild`);
	const qs = (await embed(sentences)).map(normalize);
	const D = snap.dims;
	const n = snap.chunks.length;
	return qs.map((q) => {
		const scores: { i: number; s: number }[] = [];
		for (let i = 0; i < n; i++) {
			let s = 0;
			const o = i * D;
			for (let d = 0; d < D; d++) s += q[d]! * snap.matrix[o + d]!;
			scores.push({ i, s });
		}
		scores.sort((a, b) => b.s - a.s);
		const out: { file: string; start: number; end: number; p: number }[] = [];
		for (const { i, s } of scores) {
			const c = snap.chunks[i]!;
			if (exclude.some((e) => e.path === c.path && c.start <= e.end && e.start <= c.end)) continue;
			out.push({ file: c.path, start: c.start, end: c.end, p: +s.toFixed(4) });
			if (out.length >= topk) break;
		}
		return out;
	});
}
