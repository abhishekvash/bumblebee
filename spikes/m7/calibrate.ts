/**
 * M7b calibration: jev.py (Python, the reference) vs src/review/design/jev.ts (port) on identical inputs.
 *   triage: sandbox PRs #1 #2 #5 #7 (head vs merge-base)
 *   screen: known duplicate (issuedLabel ↔ timeAgo), known non-duplicate (invoiceAmount ↔ timeAgo),
 *           near-miss (invoiceAmount ↔ formatCents)
 * Classifier outputs are probabilistic, so "agree" = same tier; numbers are reported for drift tracking.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/env.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";
import { Jev } from "../../src/review/design/jev.ts";
import { ROOT } from "../../src/runtime.ts";

const devCredentials = () => process.env.BB_CREDENTIALS ?? join(homedir(), ".pi/agent/auth.json");

const PY = join(ROOT, "src/review/design/jev.py");
const work = mkdtempSync(join(tmpdir(), "bb-cal-"));
execFileSync("gh", ["repo", "clone", "abhishekvash/bumblebee-sandbox", work, "--", "-q"]);
const g = (...a: string[]) =>
	execFileSync("git", ["-C", work, "--no-pager", ...a], { encoding: "utf8", maxBuffer: 64 << 20 });
g("fetch", "-q", "origin", "+refs/pull/*/head:refs/pr/*");
const py = <T>(args: string[]): T =>
	JSON.parse(
		execFileSync("python3", ["-I", PY, ...args, "--repo", work], {
			encoding: "utf8",
			env: {
				...process.env,
				BB_JEV_QUESTIONS: join(ROOT, "src/review/design/jev-questions.json"),
				DESIGN_REVIEW_CACHE: join(work, ".jevcache"),
			},
		}),
	) as T;
const cfg = loadConfig({ ...process.env, BB_DATA_DIR: work, BB_CREDENTIALS: devCredentials() });
const models = await createBumblebeeModels(cfg);
const jev = new Jev(models, undefined, cfg.TYPESAFE_API_KEY, cfg.models.typesafeModel);

const rows: string[] = [];
let agree = 0;
let total = 0;
for (const pr of [1, 2, 5, 7]) {
	g("checkout", "-q", "--detach", `refs/pr/${pr}`);
	const mb = g("merge-base", "origin/main", "HEAD").trim();
	const p = py<{ tier: string; structure?: number }>(["triage-diff", "--base", mb]);
	const t = await jev.triage(g("diff", "--stat", `${mb}...HEAD`), g("diff", "-U0", `${mb}...HEAD`));
	total++;
	if (p.tier === t.tier) agree++;
	rows.push(
		`| triage PR#${pr} | ${p.tier} (structure ${p.structure ?? "-"}) | ${t.tier} (structure ${t.structure ?? "-"}) | ${p.tier === t.tier ? "✅" : "❌"} |`,
	);
}
g("checkout", "-q", "--detach", "refs/pr/7");
const show = (spec: string) => g("show", `HEAD:${spec}`);
const timeAgo = show("src/utils/time.ts").split("\n").slice(1, 10).join("\n");
const formatCents = show("src/utils/money.ts").split("\n").slice(0, 3).join("\n");
const inv = show("src/billing/invoice.ts").split("\n");
const issuedLabel = inv.slice(3, 12).join("\n");
const invoiceAmount = inv.slice(13, 16).join("\n");
const pairs: [string, string, string, { file: string; start: number; end: number; text: string }[]][] = [
	[
		"dup: issuedLabel ↔ timeAgo",
		"src/billing/invoice.ts:4-12",
		issuedLabel,
		[{ file: "src/utils/time.ts", start: 2, end: 10, text: timeAgo }],
	],
	[
		"unrelated: invoiceAmount ↔ timeAgo",
		"src/billing/invoice.ts:14-16",
		invoiceAmount,
		[{ file: "src/utils/time.ts", start: 2, end: 10, text: timeAgo }],
	],
	[
		"near: invoiceAmount ↔ formatCents",
		"src/billing/invoice.ts:14-16",
		invoiceAmount,
		[{ file: "src/utils/money.ts", start: 1, end: 3, text: formatCents }],
	],
];
for (const [label, range, code, hits] of pairs) {
	const f = join(work, `hits-${total}.json`);
	writeFileSync(f, JSON.stringify(hits.map((h) => ({ ...h, via: "ck" }))));
	const p = py<{ ranked?: { tier?: string; composite?: number }[] }>(["screen", "--new-code", range, "--hits", f]);
	const t = await jev.screen(code, hits);
	const pt = p.ranked?.[0]?.tier ?? "none";
	const tt = t.ranked?.[0]?.tier ?? "none";
	total++;
	if (pt === tt) agree++;
	rows.push(
		`| screen ${label} | ${pt} (${p.ranked?.[0]?.composite ?? "-"}) | ${tt} (${(t.ranked?.[0] as { composite?: number } | undefined)?.composite ?? "-"}) | ${pt === tt ? "✅" : "❌"} |`,
	);
}
console.log(["| case | jev.py | jev.ts | agree |", "|---|---|---|---|", ...rows].join("\n"));
console.log(`\nagreement ${agree}/${total}`);
