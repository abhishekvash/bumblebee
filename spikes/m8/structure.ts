import { execFileSync } from "node:child_process";
import { blastRadiusContext, buildImportGraph, whoUses } from "../../src/atlas/structure.ts";

for (const [repo, probe] of [
	["profound-rep-monorepo", "web-app/src/lib/toast.ts"],
	["profound-backend", "utils/response.go"],
] as const) {
	const dir = `${process.env.HOME}/Projects/Work/${repo}`;
	const sha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const t0 = Date.now();
	const g = await buildImportGraph(`${dir}/.git`, sha);
	const edges = Object.values(g.imports).reduce((s, d) => s + d.length, 0);
	console.log(
		`${repo}: ${Object.keys(g.imports).length} files with imports, ${edges} edges, ${Date.now() - t0}ms; who uses ${probe}: ${whoUses(g, [probe]).length}`,
	);
	console.log(blastRadiusContext(g, [probe], 5).split("\n").slice(0, 4).join("\n"));
}
