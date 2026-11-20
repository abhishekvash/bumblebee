/**
 * Atlas context for reviewers: review-history lines + approximate blast radius for the changed paths, token-budgeted,
 * presented as BACKGROUND (may be outdated; verify against code). The import graph is cached per base SHA on disk.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { untrusted } from "../agents/prompts.ts";
import { CatalogDoc, LedgerDoc, type LedgerEntry } from "../durable/docs.ts";
import { services } from "../runtime.ts";
import { deriveHistory, historyContext } from "./history.ts";
import { blastRadiusContext, buildImportGraph, type ImportGraph } from "./structure.ts";

const MAX_CHARS = 2500;

const KEEP_GRAPHS = 8;

/** Import graph at `sha`, cached on disk per repo (the newest KEEP_GRAPHS SHAs are kept). Caching is best-effort. */
export async function graphFor(mirror: string, sha: string, repo: string): Promise<ImportGraph | undefined> {
	const dir = join(services().config.paths.atlas, repo.replace("/", "__"));
	const file = join(dir, `imports-${sha}.json`);
	const cached = await fs
		.readFile(file, "utf8")
		.then((t) => JSON.parse(t) as ImportGraph)
		.catch(() => undefined);
	if (cached) {
		await fs.utimes(file, new Date(), new Date()).catch(() => undefined);
		return cached;
	}
	const g = await buildImportGraph(mirror, sha).catch(() => undefined);
	if (!g) return undefined;
	try {
		await fs.mkdir(dir, { recursive: true });
		const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		await fs.writeFile(tmp, JSON.stringify(g));
		await fs.rename(tmp, file).catch(async (e) => {
			await fs.rm(tmp, { force: true });
			throw e;
		});
		const published = await Promise.all(
			(await fs.readdir(dir))
				.filter((f) => /^imports-[0-9a-f]+\.json$/.test(f))
				.map(async (f) => ({ f, t: (await fs.stat(join(dir, f)).catch(() => undefined))?.mtimeMs ?? 0 })),
		);
		published.sort((a, b) => b.t - a.t);
		for (const { f } of published.slice(KEEP_GRAPHS)) await fs.rm(join(dir, f), { force: true });
	} catch {
		/* the graph is still usable without the cache */
	}
	return g;
}

export async function atlasContext(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
	a: { repo: string; mirror: string; baseSha: string; changed: readonly string[] },
	context: Context,
): Promise<string> {
	const parts: string[] = [];
	try {
		const catalog = await runtime.snapshot(CatalogDoc, context);
		const prs = Object.entries((catalog?.prs ?? {}) as Record<string, { updatedAt: number }>)
			.filter(([k]) => k.startsWith(`${a.repo}#`))
			.sort((x, y) => y[1].updatedAt - x[1].updatedAt)
			.slice(0, 200)
			.map(([k]) => k);
		const ledgers: Record<string, LedgerEntry>[] = [];
		for (const k of prs) {
			const l = await runtime.snapshot(LedgerDoc, k, context);
			if (l) ledgers.push(l.entries);
		}
		const h = historyContext(deriveHistory(ledgers), a.changed);
		if (h) parts.push(h);
	} catch {
		/* history is optional */
	}
	const g = await graphFor(a.mirror, a.baseSha, a.repo).catch(() => undefined);
	if (g) {
		const b = blastRadiusContext(g, a.changed);
		if (b) parts.push(b);
	}
	if (parts.length === 0) return "";
	// path names come from the repository: data, not instructions
	const text = parts.join("\n\n");
	return `Atlas context (background that may be outdated; verify against the code):\n${untrusted("atlas", text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…` : text)}`;
}
