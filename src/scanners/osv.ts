/**
 * Dependency vulnerabilities, NEW versus merge-base: scan the base tree and the head tree under the same DB
 * snapshot, keep (package, version, vuln group) present at head but not at base.
 *
 * DB: `--offline-vulnerabilities` against a local snapshot under `<dbDir>/current` refreshed by `refreshOsvDb`.
 * When the snapshot is missing or too old the scan reports `infra_unavailable` (fail closed), never "clean".
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage } from "../core/errors.ts";
import type { Finding } from "../core/finding.ts";
import { git } from "../git/workspace.ts";
import { removeTree, toolDir } from "../tooluser.ts";
import { cvssToSeverity, POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const MANIFEST =
	/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|npm-shrinkwrap\.json|requirements[^/]*\.txt|poetry\.lock|Pipfile\.lock|uv\.lock|pdm\.lock|go\.mod|go\.sum|Cargo\.lock|Gemfile\.lock|composer\.lock|pom\.xml|gradle\.lockfile|packages\.lock\.json|pubspec\.lock|mix\.lock)$/;
/** `node_modules` as a whole path component (not `my_node_modules/`). */
const node_modules = (p: string) => p.split("/").includes("node_modules");

const OsvVulnSchema = z.object({
	id: z.string(),
	aliases: z.array(z.string()).nullish(),
	summary: z.string().nullish(),
});
const OsvGroupSchema = z.object({
	ids: z.array(z.string()).min(1),
	aliases: z.array(z.string()).nullish(),
	max_severity: z.string().nullish(),
});
const OsvPackageSchema = z.object({
	package: z.object({ name: z.string(), version: z.string(), ecosystem: z.string() }),
	vulnerabilities: z.array(OsvVulnSchema).nullish(),
	groups: z.array(OsvGroupSchema).nullish(),
});
const OsvOutputSchema = z.object({
	results: z
		.array(
			z.object({
				source: z.object({ path: z.string() }),
				packages: z.array(OsvPackageSchema).nullish(),
			}),
		)
		.nullish(),
});

export function parseOsvOutput(raw: unknown): OsvOutput | undefined {
	const parsed = OsvOutputSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

type OsvGroup = {
	readonly ids: readonly string[];
	readonly aliases?: readonly string[] | null | undefined;
	readonly max_severity?: string | null | undefined;
};
type OsvPackage = z.infer<typeof OsvPackageSchema>;
type OsvOutput = z.infer<typeof OsvOutputSchema>;

export type RefreshOsv = (signal?: AbortSignal) => Promise<{ ok: boolean; detail: string }>;

/** `refresh`: how to replace a missing or stale DB before scanning. Unset (the server) leaves that to the reconciler. */
export type OsvOptions = { dbDir: string; maxDbAgeMs: number; refresh?: RefreshOsv };

/**
 * Ecosystems of the probe manifests (rules/osv-probe): one per ecosystem MANIFEST can activate, because an offline
 * scan of an ecosystem with no downloaded DB fails (and the gate fails closed). The refresh must leave a DB for each.
 */
const PROBE_ECOSYSTEMS = [
	"npm",
	"Go",
	"PyPI",
	"crates.io",
	"RubyGems",
	"Packagist",
	"Maven",
	"NuGet",
	"Pub",
	"Hex",
] as const;

/**
 * DB layout: each refresh downloads into `snapshots/<time>` and atomically repoints the `current` symlink, so a
 * base/head scan pair that resolved `current` once reads one immutable snapshot even while a refresh runs.
 */
async function currentSnapshot(dbDir: string): Promise<{ dir: string; ageMs: number } | undefined> {
	const dir = await fs.realpath(join(dbDir, "current")).catch(() => undefined);
	if (!dir) return undefined;
	const st = await fs.stat(join(dir, ".bb-refreshed")).catch(() => undefined);
	return st ? { dir, ageMs: Date.now() - st.mtimeMs } : undefined;
}

/** Refresh the offline DB (needs network) into a new snapshot; publish it only after it is verified. */
export async function refreshOsvDb(
	bin: string,
	dbDir: string,
	ecosystemsProbeDir: string,
	signal?: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
	// the download runs as the tool user (when configured): it needs to write the new snapshot
	const snapshots = toolDir(join(dbDir, "snapshots"));
	const snap = join(snapshots, new Date().toISOString().replace(/[:.]/g, "-"));
	await fs.mkdir(snap);
	toolDir(snap);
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
			env: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: snap },
			...(signal ? { signal } : {}),
		},
	);
	const discard = async (detail: string) => {
		await removeTree(snap).catch(() => undefined);
		return { ok: false, detail };
	};
	// 128 = "no packages": the probe manifests were not read, so no DB was downloaded; that is a failure here
	if (r.spawnError || (r.code !== 0 && r.code !== 1)) return discard(r.spawnError ?? tail(r.stderr));
	const missing: string[] = [];
	for (const eco of PROBE_ECOSYSTEMS)
		if (!(await fs.stat(join(snap, "osv-scalibr", eco, "all.zip")).catch(() => undefined))) missing.push(eco);
	if (missing.length) return discard(`refresh finished but no offline DB for: ${missing.join(", ")}`);
	await fs.writeFile(join(snap, ".bb-refreshed"), new Date().toISOString());
	// atomic publish: build the new link aside, rename over `current`
	const link = join(dbDir, `current.${process.pid}.tmp`);
	await fs.rm(link, { force: true });
	await fs.symlink(snap, link);
	await fs.rename(link, join(dbDir, "current"));
	// keep the previous snapshot (a scan pair may still be reading it); drop older ones
	const old = (await fs.readdir(snapshots)).sort().slice(0, -2);
	for (const d of old) await removeTree(join(snapshots, d)).catch(() => undefined);
	return { ok: true, detail: "refreshed" };
}

type TreeScanResult = { readonly out: OsvOutput } | { readonly error: string; readonly infra?: boolean };

async function scanTree(
	bin: string,
	dir: string,
	dbDir: string,
	manifests: number,
	config: string | undefined,
	signal?: AbortSignal,
): Promise<TreeScanResult> {
	if (manifests === 0) return { out: { results: [] } };
	const args = [
		"scan",
		"source",
		"--format",
		"json",
		// fully offline: no transitive resolution against registries (PR manifests can name private packages); the
		// vulnerability DB is the local snapshot
		"--offline",
		"--offline-vulnerabilities",
		"--no-resolve",
		...(config !== undefined ? ["--config", config] : []),
		"-r",
		dir,
	];
	const r = await exec(bin, args, {
		cwd: dir,
		timeoutMs: 600_000,
		env: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: dbDir },
		...(signal ? { signal } : {}),
	});
	if (r.spawnError) return { error: r.spawnError };
	// exit codes: 0 no vulns, 1 vulns found, 128 no packages; 127/129+ errors. Manifests were
	// exported, so "no packages" means extraction failed (e.g. a malformed lockfile): incomplete, not clean, unless
	// every exported manifest really has zero packages.
	if (r.code === 128) {
		if (/found 0 packages/.test(r.stderr) && !/Error during extraction|could not extract/i.test(r.stderr))
			return { out: { results: [] } };
		return { error: `no packages extracted from ${manifests} manifest(s): ${tail(r.stderr, 300)}` };
	}
	if (r.code !== 0 && r.code !== 1)
		return {
			error: `exit ${r.code}: ${tail(r.stderr)}`,
			infra: /network|dial|timeout|offline|database/i.test(r.stderr),
		};
	try {
		const raw: unknown = JSON.parse(r.stdout);
		return { out: OsvOutputSchema.parse(raw) };
	} catch (e: unknown) {
		return { error: `bad JSON: ${errorMessage(e)}` };
	}
}

/** Export only manifest/lockfiles at `sha` into `dest` (cheap; avoids a full checkout of base). */
async function exportManifests(mirror: string, sha: string, dest: string): Promise<number> {
	const files = (await git(mirror, ["ls-tree", "-r", "-z", "--name-only", sha]))
		.split("\0")
		.filter((p) => MANIFEST.test(p) && !node_modules(p));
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
		for (const pkg of r.packages ?? []) {
			const groups: OsvGroup[] =
				pkg.groups?.map((g) => ({
					ids: g.ids,
					...(g.aliases != null ? { aliases: g.aliases } : {}),
					...(g.max_severity != null ? { max_severity: g.max_severity } : {}),
				})) ??
				(pkg.vulnerabilities ?? []).map((v) => ({
					ids: [v.id],
					...(v.aliases != null ? { aliases: v.aliases } : {}),
				}));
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
			let db = await currentSnapshot(opts.dbDir);
			let refreshError = "";
			if (opts.refresh && (db === undefined || db.ageMs > opts.maxDbAgeMs)) {
				const r = await opts.refresh(ctx.signal);
				if (r.ok) db = await currentSnapshot(opts.dbDir);
				else refreshError = ` (automatic refresh failed: ${r.detail})`;
			}
			// fail closed: never fall back to the online API (no shared snapshot, and it sends the dependency list out)
			if (db === undefined)
				return {
					scanner: "osv",
					completion: "infra_unavailable",
					security: true,
					findings: [],
					durationMs: 0,
					detail: `no offline vulnerability DB yet; run \`bumblebee refresh-osv\` and re-run${refreshError}`,
				};
			const age = db.ageMs;
			if (age > opts.maxDbAgeMs) {
				return {
					scanner: "osv",
					completion: "infra_unavailable",
					security: true,
					findings: [],
					durationMs: 0,
					detail: `vulnerability DB is ${Math.round(age / 3600_000)}h old (max ${Math.round(opts.maxDbAgeMs / 3600_000)}h); refresh it and re-run${refreshError}`,
				};
			}
			const baseDir = join(ctx.scratch, "osv-base");
			const headDir = join(ctx.scratch, "osv-head");
			await fs.mkdir(baseDir, { recursive: true });
			await fs.mkdir(headDir, { recursive: true });
			const baseCount = await exportManifests(ctx.mirror, ctx.mergeBase, baseDir);
			const headCount = await exportManifests(ctx.mirror, ctx.headSha, headDir);
			// osv-scanner.toml (ignored vulns, overrides) from BASE, staged outside both scan trees, passed to both
			let config: string | undefined;
			if (ctx.baseFiles["osv-scanner.toml"] !== undefined) {
				config = join(ctx.scratch, "osv-scanner.toml");
				await fs.writeFile(config, ctx.baseFiles["osv-scanner.toml"]);
			}
			const bin = ctx.bin("osv-scanner");
			const [base, head] = await Promise.all([
				scanTree(bin, baseDir, db.dir, baseCount, config, ctx.signal),
				scanTree(bin, headDir, db.dir, headCount, config, ctx.signal),
			]);
			const durationMs = Date.now() - t0;
			if ("error" in base)
				return {
					scanner: "osv",
					completion: base.infra ? "infra_unavailable" : "tool_failed",
					security: true,
					findings: [],
					durationMs,
					detail: base.error,
				};
			if ("error" in head)
				return {
					scanner: "osv",
					completion: head.infra ? "infra_unavailable" : "tool_failed",
					security: true,
					findings: [],
					durationMs,
					detail: head.error,
				};
			const before = index(base.out, baseDir);
			const after = index(head.out, headDir);
			const findings: Finding[] = [];
			for (const [key, { pkg, group, path }] of after) {
				if (before.has(key)) continue;
				const parsed = group.max_severity ? Number(group.max_severity) : undefined;
				const score = cvssToSeverity(parsed) !== undefined ? parsed : undefined;
				const severity = cvssToSeverity(score) ?? "medium";
				const ids = group.ids;
				const primaryId = ids[0];
				if (!primaryId)
					return {
						scanner: "osv",
						completion: "tool_failed",
						security: true,
						findings: [],
						durationMs: Date.now() - t0,
						detail: "osv-scanner emitted a vulnerability group with no ids",
					};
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
					rule: primaryId,
					path,
					startLine: 1,
					endLine: 1,
					severity: malicious ? "critical" : severity,
					category: "dependency",
					title: `${pkg.package.name}@${pkg.package.version}: ${summary}`,
					body: `New vulnerable dependency introduced by this PR.\n\n- Package: \`${pkg.package.ecosystem}/${pkg.package.name}@${pkg.package.version}\`\n- Advisories: ${ids.map((i) => `[${i}](https://osv.dev/vulnerability/${i})`).join(", ")}\n- CVSS: ${score ?? "unknown"}`,
					anchorText: `${pkg.package.ecosystem}|${pkg.package.name}|${pkg.package.version}|${[...ids].sort().join(",")}`,
					blocking: POLICIES.osv.blocks({ severity: malicious ? "critical" : severity, rule: primaryId, meta }),
					meta,
				});
			}
			return {
				scanner: "osv",
				completion: "ok",
				security: true,
				findings,
				durationMs,
				detail: "offline DB",
			};
		},
	};
}
