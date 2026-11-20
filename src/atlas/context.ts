/**
 * Atlas context for reviewers: review-history lines + approximate blast radius for the changed paths, token-budgeted,
 * presented as BACKGROUND (may be outdated; verify against code). The import graph is cached per base SHA on disk.
 */
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { CatalogDoc, LedgerDoc, type LedgerEntry } from "../durable/docs.ts";
import { services } from "../runtime.ts";
import { deriveHistory, historyContext } from "./history.ts";
import { blastRadiusContext, buildImportGraph, type ImportGraph } from "./structure.ts";

const MAX_CHARS = 2500;

/** Import graph at `sha`, cached on disk per repo (only the newest SHA is kept). */
export async function graphFor(mirror: string, sha: string, repo: string): Promise<ImportGraph | undefined> {
	const dir = join(services().config.paths.atlas, repo.replace("/", "__"));
	const file = join(dir, `imports-${sha}.json`);
	if (existsSync(file)) return JSON.parse(await fs.readFile(file, "utf8")) as ImportGraph;
	const g = await buildImportGraph(mirror, sha).catch(() => undefined);
	if (!g) return undefined;
	await fs.mkdir(dir, { recursive: true });
	await fs.writeFile(`${file}.tmp`, JSON.stringify(g));
	await fs.rename(`${file}.tmp`, file);
	for (const f of await fs.readdir(dir))
		if (f.startsWith("imports-") && f !== `imports-${sha}.json`) await fs.rm(join(dir, f), { force: true });
	return g;
}

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
export async function atlasContext(
	runtime: any,
	a: { repo: string; mirror: string; baseSha: string; changed: readonly string[] },
	context: Context,
): Promise<string> {
	const parts: string[] = [];
	try {
		const catalog = await runtime.snapshot(CatalogDoc, context);
		const prs = Object.keys(catalog?.prs ?? {})
			.filter((k) => k.startsWith(`${a.repo}#`))
			.slice(-200);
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
	const g = await graphFor(a.mirror, a.baseSha, a.repo);
	if (g) {
		const b = blastRadiusContext(g, a.changed);
		if (b) parts.push(b);
	}
	if (parts.length === 0) return "";
	const text = `Atlas context (background that may be outdated; verify against the code):\n${parts.join("\n\n")}`;
	return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…` : text;
}
