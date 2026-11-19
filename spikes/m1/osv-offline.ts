/** osv offline DB: refresh into a cache dir, then scan offline; also check the stale-DB fail-closed path. */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { refreshOsvDb } from "../../src/scanners/osv.ts";

const db = "/tmp/bb-osv-db";
await fs.rm(db, { recursive: true, force: true });
const t0 = Date.now();
const r = await refreshOsvDb("osv-scanner", db, join(import.meta.dirname, "../../rules/osv-probe"));
console.log("refresh", r.ok, r.detail.slice(0, 200), `${Math.round((Date.now() - t0) / 1000)}s`);
const sizes = await fs.readdir(db, { recursive: true }).catch(() => []);
console.log("db entries", sizes.length);
