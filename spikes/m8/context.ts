/** atlasContext on profound-backend: changing utils/response.go → blast radius lines; with seeded ledgers → history lines. */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { atlasContext } from "../../src/atlas/context.ts";
import { loadConfig } from "../../src/config/env.ts";
import { CatalogDoc, LedgerDoc } from "../../src/durable/docs.ts";
import { log } from "../../src/log.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness } from "../../src/server.ts";

setServices({ config: loadConfig({ BB_DATA_DIR: mkdtempSync(join(tmpdir(), "bb-atlas-")) }), log } as never);
const h = await openHarness(new MemoryStorage(), createModels() as never);
const repo = "Profound-Club/profound-backend";
await h.commit(async (tx) => {
	const cat = await tx.doc(CatalogDoc);
	for (const n of [1, 2, 3]) {
		cat.prs[`${repo}#${n}`] = { open: false, updatedAt: 0 };
		const l = await tx.doc(LedgerDoc, `${repo}#${n}`, null);
		l.entries[`f${n}`] = {
			fp: `f${n}`,
			origin: "ai:general",
			rule: "correctness",
			path: "utils/response.go",
			startLine: 10,
			endLine: 10,
			side: "RIGHT",
			severity: "medium",
			title: "nil check",
			deterministic: false,
			blocking: false,
			status: n === 1 ? "fixed" : "open",
			firstSeenSha: "x",
			lastSeenSha: "x",
			commentId: null,
			threadId: null,
			inSummary: false,
			waiver: null,
			suppressedBy: null,
		};
	}
}, ctx);
const dir = `${process.env.HOME}/Projects/Work/profound-backend`;
const sha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const runtime = { snapshot: (...a: unknown[]) => (h.snapshot as (...x: unknown[]) => unknown)(...a) };
const t0 = Date.now();
console.log(
	await atlasContext(runtime, { repo, mirror: `${dir}/.git`, baseSha: sha, changed: ["utils/response.go"] }, ctx),
);
console.log(`(${Date.now() - t0}ms, cached next time)`);
const t1 = Date.now();
await atlasContext(runtime, { repo, mirror: `${dir}/.git`, baseSha: sha, changed: ["utils/response.go"] }, ctx);
console.log(`second call ${Date.now() - t1}ms`);
await h.close(ctx);
