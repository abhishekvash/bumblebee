/**
 * The import graph of a revision, cached on disk per repo and SHA. Used by the review plan (concerns and the hunters'
 * interface slices). The reviewer "atlas context" section was retired in round 4.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { services } from "../runtime.ts";
import { buildImportGraph, type ImportGraph } from "./structure.ts";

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
