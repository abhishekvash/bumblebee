import { buildImportGraph } from "../../src/atlas/structure.ts";
import { fileWeights, generatedByHeader, planAreas } from "../../src/review/areas.ts";

const [repo, from, to] = process.argv.slice(2) as [string, string, string];
const t0 = Date.now();
const weights = await fileWeights(repo, from, to);
const changed = new Set(weights.map((w) => w.path));
const g = await buildImportGraph(repo, to);
const edges = new Map<string, string[]>();
for (const [f, deps] of Object.entries(g.imports))
	if (changed.has(f))
		edges.set(
			f,
			deps.filter((d) => changed.has(d)),
		);
const generated = await generatedByHeader(repo, to, weights);
const plan = planAreas(weights, edges, { exclude: (p) => generated.has(p) });
console.log(
	`files ${weights.length} logic-lines ${plan.totalLines} concerns ${plan.concerns.length} areas ${plan.areas.length} skipped ${plan.skipped.length} (${Date.now() - t0}ms)`,
);
for (const a of plan.areas) console.log(`  AREA ${a.name}  files ${a.paths.length}  ~${a.lines}`);
console.log(
	"  top concerns:",
	plan.concerns
		.slice(0, 6)
		.map((c) => `${c.name}(${c.paths.length}f ~${c.lines})`)
		.join(" | "),
);
console.log("  NUDGE:", plan.stackNudge ?? "(none)");
