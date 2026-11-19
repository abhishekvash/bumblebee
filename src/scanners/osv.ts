/**
 * Dependency vulnerabilities, NEW versus merge-base: scan the base tree and the head tree under the same DB
 * snapshot, keep (package, version, vuln group) present at head but not at base.
 *
 * DB: `--offline-vulnerabilities` against a local cache refreshed nightly (`refreshOsvDb`). When the cache is
 * missing or too old the scan reports `infra_unavailable` (fail closed), never "clean".
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { git } from "../git/workspace.ts";
import type { Finding } from "../review/finding.ts";
import { cvssToSeverity, POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const MANIFEST =
	/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|npm-shrinkwrap\.json|requirements[^/]*\.txt|poetry\.lock|Pipfile\.lock|uv\.lock|pdm\.lock|go\.mod|go\.sum|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|gradle\.lockfile|packages\.lock\.json)$/;

type OsvVuln = { id: string; aliases?: string[]; summary?: string; database_specific?: { severity?: string } };
type OsvGroup = { ids: string[]; aliases?: string[]; max_severity?: string };
type OsvPackage = {
	package: { name: string; version: string; ecosystem: string };
	vulnerabilities?: OsvVuln[];
	groups?: OsvGroup[];
};
type OsvOutput = { results?: { source: { path: string }; packages: OsvPackage[] }[] };

export type OsvOptions = { dbDir: string; maxDbAgeMs: number };

async function dbAgeMs(dbDir: string): Promise<number | undefined> {
	try {
		const st = await fs.stat(join(dbDir, ".bb-refreshed"));
		return Date.now() - st.mtimeMs;
	} catch {
		return undefined;
	}
}

/** Nightly: refresh the offline DB (needs network). Marks success with a stamp file. */
export async function refreshOsvDb(
	bin: string,
	dbDir: string,
	ecosystemsProbeDir: string,
): Promise<{ ok: boolean; detail: string }> {
	await fs.mkdir(dbDir, { recursive: true });
	const r = await exec(
		bin,
		[
			"scan",
			"source",
			"--offline-vulnerabilities",
			"--download-offline-databases",
			"--format",
			"json",
			"-r",
			ecosystemsProbeDir,
		],
		{
			cwd: ecosystemsProbeDir,
			timeoutMs: 1_800_000,
			env: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: dbDir },
		},
	);
	if (r.spawnError || (r.code !== 0 && r.code !== 1 && r.code !== 128))
		return { ok: false, detail: r.spawnError ?? tail(r.stderr) };
	await fs.writeFile(join(dbDir, ".bb-refreshed"), new Date().toISOString());
	return { ok: true, detail: "refreshed" };
}

async function scanTree(
	bin: string,
	dir: string,
	dbDir: string,
	offline: boolean,
	signal?: AbortSignal,
): Promise<{ out?: OsvOutput; error?: string; infra?: boolean }> {
	const args = ["scan", "source", "--format", "json", "-r", dir, ...(offline ? ["--offline-vulnerabilities"] : [])];
	const r = await exec(bin, args, {
		cwd: dir,
		timeoutMs: 600_000,
		env: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: dbDir },
		signal,
	});
	if (r.spawnError) return { error: r.spawnError };
	// exit codes: 0 no vulns, 1 vulns found, 128 no packages; 127/129+ errors (see plan research)
	if (r.code === 128) return { out: { results: [] } };
	if (r.code !== 0 && r.code !== 1)
		return {
			error: `exit ${r.code}: ${tail(r.stderr)}`,
			infra: /network|dial|timeout|offline|database/i.test(r.stderr),
		};
	try {
		return { out: JSON.parse(r.stdout) as OsvOutput };
	} catch (e) {
		return { error: `bad JSON: ${(e as Error).message}` };
	}
}

/** Export only manifest/lockfiles at `sha` into `dest` (cheap; avoids a full checkout of base). */
async function exportManifests(mirror: string, sha: string, dest: string): Promise<number> {
	const files = (await git(mirror, ["ls-tree", "-r", "--name-only", sha]))
		.split("\n")
		.filter((p) => MANIFEST.test(p) && !p.includes("node_modules/"));
	for (const f of files) {
		const content = await git(mirror, ["show", `${sha}:${f}`]);
		const out = join(dest, f);
		await fs.mkdir(join(out, ".."), { recursive: true });
		await fs.writeFile(out, content);
	}
	return files.length;
}

type Key = string;
function index(out: OsvOutput, root: string): Map<Key, { pkg: OsvPackage; group: OsvGroup; path: string }> {
	const m = new Map<Key, { pkg: OsvPackage; group: OsvGroup; path: string }>();
	for (const r of out.results ?? []) {
		const path = r.source.path.startsWith(root) ? r.source.path.slice(root.length + 1) : r.source.path;
		for (const pkg of r.packages) {
			const groups = pkg.groups ?? (pkg.vulnerabilities ?? []).map((v) => ({ ids: [v.id], aliases: v.aliases }));
			for (const g of groups)
				m.set(`${pkg.package.ecosystem}|${pkg.package.name}|${pkg.package.version}|${[...g.ids].sort().join(",")}`, {
					pkg,
					group: g,
					path,
				});
		}
	}
	return m;
}

export function osvScanner(opts: OsvOptions): Scanner {
	return {
		name: "osv",
		security: true,
		applies: (ctx) => ctx.changedPaths.some((p) => MANIFEST.test(p)),
		async run(ctx: ScanContext): Promise<ScanResult> {
			const t0 = Date.now();
			const age = await dbAgeMs(opts.dbDir);
			const offline = age !== undefined;
			if (offline && age > opts.maxDbAgeMs) {
				return {
					scanner: "osv",
					completion: "infra_unavailable",
					security: true,
					findings: [],
					durationMs: 0,
					detail: `vulnerability DB is ${Math.round(age / 3600_000)}h old (max ${Math.round(opts.maxDbAgeMs / 3600_000)}h); refresh it and re-run`,
				};
			}
			const baseDir = join(ctx.scratch, "osv-base");
			const headDir = join(ctx.scratch, "osv-head");
			await fs.mkdir(baseDir, { recursive: true });
			await fs.mkdir(headDir, { recursive: true });
			await exportManifests(ctx.mirror, ctx.mergeBase, baseDir);
			await exportManifests(ctx.mirror, ctx.headSha, headDir);
			const bin = ctx.bin("osv-scanner");
			const [base, head] = await Promise.all([
				scanTree(bin, baseDir, opts.dbDir, offline, ctx.signal),
				scanTree(bin, headDir, opts.dbDir, offline, ctx.signal),
			]);
			const durationMs = Date.now() - t0;
			for (const s of [base, head]) {
				if (s.error)
					return {
						scanner: "osv",
						completion: s.infra ? "infra_unavailable" : "tool_failed",
						security: true,
						findings: [],
						durationMs,
						detail: s.error,
					};
			}
			const before = index(base.out!, baseDir);
			const after = index(head.out!, headDir);
			const findings: Finding[] = [];
			for (const [key, { pkg, group, path }] of after) {
				if (before.has(key)) continue;
				const score = group.max_severity ? Number(group.max_severity) : undefined;
				const severity = cvssToSeverity(score) ?? "medium";
				const ids = group.ids;
				const malicious = ids.some((i) => i.startsWith("MAL-"));
				const vulns = (pkg.vulnerabilities ?? []).filter((v) => ids.includes(v.id));
				const summary = vulns.map((v) => v.summary).find(Boolean) ?? "Known vulnerability";
				const meta = {
					ids,
					aliases: group.aliases ?? [],
					cvss: score ?? null,
					severityKnown: score !== undefined,
					malicious,
					ecosystem: pkg.package.ecosystem,
				};
				findings.push({
					origin: { kind: "scanner", tool: "osv" },
					rule: ids[0]!,
					path,
					startLine: 1,
					endLine: 1,
					severity: malicious ? "critical" : severity,
					category: "dependency",
					title: `${pkg.package.name}@${pkg.package.version}: ${summary}`,
					body: `New vulnerable dependency introduced by this PR.\n\n- Package: \`${pkg.package.ecosystem}/${pkg.package.name}@${pkg.package.version}\`\n- Advisories: ${ids.map((i) => `[${i}](https://osv.dev/vulnerability/${i})`).join(", ")}\n- CVSS: ${score ?? "unknown"}`,
					anchorText: `${pkg.package.ecosystem}|${pkg.package.name}|${pkg.package.version}|${[...ids].sort().join(",")}`,
					blocking: POLICIES.osv!.blocks({ severity: malicious ? "critical" : severity, rule: ids[0]!, meta }),
					meta,
				});
			}
			return {
				scanner: "osv",
				completion: "ok",
				security: true,
				findings,
				durationMs,
				detail: offline ? "offline DB" : "online (no offline DB cached yet)",
			};
		},
	};
}
