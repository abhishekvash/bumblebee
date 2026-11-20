/** Advisory scanners on a fixture repo: new-only findings, pre-existing debt filtered. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADVISORY_SCANNERS } from "../../src/scanners/advisory.ts";
import { binResolver, runScanners } from "../../src/scanners/registry.ts";

const d = mkdtempSync(join(tmpdir(), "bb-adv-"));
const g = (...a: string[]) => execFileSync("git", ["-C", d, ...a], { encoding: "utf8" });
g("init", "-q", "-b", "main");
mkdirSync(join(d, "svc"));
mkdirSync(join(d, ".github/workflows"), { recursive: true });
writeFileSync(join(d, "svc/app.py"), "import subprocess\ndef old(cmd):\n    return subprocess.call(cmd, shell=True)\n");
writeFileSync(join(d, "Dockerfile"), "FROM ubuntu:latest\n");
mkdirSync(join(d, "src"));
writeFileSync(join(d, "package.json"), '{"name":"x","version":"1.0.0","type":"module","main":"src/index.ts"}\n');
writeFileSync(join(d, "src/a.ts"), "export function used() { return 1; }\n");
writeFileSync(join(d, "src/index.ts"), 'import { used } from "./a.ts";\nconsole.log(used());\n');
g("add", "-A");
g("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "base");
const base = g("rev-parse", "HEAD").trim();
writeFileSync(
	join(d, "svc/app.py"),
	"import subprocess, hashlib\ndef old(cmd):\n    return subprocess.call(cmd, shell=True)\ndef h(x):\n    return hashlib.md5(x).hexdigest()\ndef f(a=[]):\n    return a\n",
);
writeFileSync(join(d, "Dockerfile"), "FROM ubuntu:latest\nRUN apt-get update && apt-get install -y curl\n");
writeFileSync(
	join(d, ".github/workflows/ci.yml"),
	'on: pull_request_target\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with: { ref: "${{ github.event.pull_request.head.sha }}" }\n      - run: echo "${{ github.event.pull_request.title }}"\n',
);
writeFileSync(join(d, "src/a.ts"), "export function used() { return 1; }\nexport function unused() { return 2; }\n");
g("add", "-A");
g("-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "head");
const head = g("rev-parse", "HEAD").trim();
const results = await runScanners(
	ADVISORY_SCANNERS,
	{
		mirror: join(d, ".git"),
		worktree: d,
		headSha: head,
		baseSha: base,
		mergeBase: base,
		changedPaths: ["svc/app.py", "Dockerfile", ".github/workflows/ci.yml", "src/a.ts"],
		baseFiles: {},
		bin: binResolver(join(import.meta.dirname, "../../.tools")),
	},
	join(d, ".scratch"),
);
for (const r of results) {
	console.log(
		`${r.scanner}: ${r.completion}${r.detail ? ` (${r.detail.slice(0, 100)})` : ""} new=${r.findings.filter((f) => !f.meta?.preexisting).length} pre=${r.findings.filter((f) => f.meta?.preexisting).length}`,
	);
	for (const f of r.findings)
		console.log(`   ${f.meta?.preexisting ? "pre" : "NEW"} ${f.path}:${f.startLine} ${f.rule} ${f.title.slice(0, 70)}`);
}
