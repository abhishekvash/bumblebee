/**
 * Per-repo configuration, always read from the PR's BASE commit, so a PR can't weaken its own review:
 *   .bumblebee/config.yml, .bumblebee/review.md, .bumblebee/learnings.md, .bumblebee/checks/*.md (+ their rule files),
 *   .opencodereview/rule.json, and scanner config/ignore files.
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { listTree, showFile } from "../git/workspace.ts";
import { services } from "../runtime.ts";

const RepoConfigSchema = z
	.object({
		enabled: z.boolean().default(true),
		exclude: z.array(z.string()).default([]),
		minSeverity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
		/** Optional cap on inline AI comments per review (the rest go to the summary). Off by default. */
		maxInline: z.number().int().positive().optional(),
		scanners: z.record(z.string(), z.boolean()).default({}),
		checks: z
			.object({ design: z.boolean().default(true) })
			.partial()
			.default({}),
		background: z.string().optional(),
		ai: z.boolean().default(true),
		/** Retired in round 4 (the lead pass); parsed only to warn. */
		lead: z.boolean().default(false),
		/** Retired in round 4: the funnel is the only pipeline. `legacy` still parses, only to warn. */
		pipeline: z.enum(["funnel", "legacy"]).default("funnel"),
	})
	.passthrough();
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

const CheckFrontmatter = z.object({
	name: z.string().min(1),
	paths: z.array(z.string()).min(1),
	severity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
	model: z.enum(["fast", "deep"]).default("fast"),
	blocking: z.boolean().default(false),
	rule: z.string().optional(),
	llm: z.boolean().default(true),
});
export type CheckDef = z.infer<typeof CheckFrontmatter> & {
	file: string;
	instructions: string;
	ruleYaml?: string;
	/** Defined but unusable (missing rule file, `llm: false` without a rule): runChecks fails it, so a blocking one
	 * fails the gate instead of disappearing. */
	invalid?: string;
};

export type BaseConfig = {
	readonly config: RepoConfig;
	readonly configErrors: string[];
	readonly reviewMd?: string;
	readonly learningsMd?: string;
	readonly checks: CheckDef[];
	readonly ocrRuleJson?: string;
	/** Scanner config files from base, by repo path (e.g. ".gitleaks.toml"). */
	readonly scannerFiles: Record<string, string>;
};

/** Scanners Bumblebee no longer runs (no actionable findings); a config that still names them gets a config problem. */
const REMOVED_SCANNERS = ["fallow", "ruff", "hadolint"] as const;

const SCANNER_FILES = [
	".gitleaks.toml",
	".betterleaks.toml",
	".gitleaksignore",
	".betterleaksignore",
	".semgrepignore",
	".checkov.yml",
	".checkov.yaml",
	"osv-scanner.toml",
	".github/actionlint.yaml",
	".github/actionlint.yml",
];

function splitFrontmatter(text: string): { data: unknown; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return { data: {}, body: text };
	return { data: parseYaml(m[1]!) ?? {}, body: m[2]! };
}

/**
 * Dev/demo only: BB_DEV_CONFIG_DIR points at a local directory whose `.bumblebee/` replaces the base branch's, so a
 * dry run can try checks on a repo that has none yet. Honoured only inside a dry run: on a server config must come from
 * base, even when the variable is inherited.
 */
function devConfigDir(): string | undefined {
	const dir = process.env.BB_DEV_CONFIG_DIR;
	if (!dir) return undefined;
	try {
		return services().dryRun ? dir : undefined;
	} catch {
		return undefined;
	}
}

async function devOverlay(): Promise<((path: string) => Promise<string | undefined>) | undefined> {
	const dir = devConfigDir();
	if (!dir) return undefined;
	const { readFile } = await import("node:fs/promises");
	const { join } = await import("node:path");
	return (path: string) => readFile(join(dir, path), "utf8").catch(() => undefined);
}

async function devList(prefix: string): Promise<string[]> {
	const dir = devConfigDir();
	if (!dir) return [];
	const { readdir } = await import("node:fs/promises");
	const { join } = await import("node:path");
	return (await readdir(join(dir, prefix)).catch(() => [] as string[])).map((f) => `${prefix}/${f}`);
}

export async function loadBaseConfig(mirror: string, baseSha: string): Promise<BaseConfig> {
	const errors: string[] = [];
	const dev = await devOverlay();
	const read = async (path: string) =>
		dev && path.startsWith(".bumblebee/") ? dev(path) : showFile(mirror, baseSha, path);
	let config = RepoConfigSchema.parse({});
	const rawConfig = (await read(".bumblebee/config.yml")) ?? (await read(".bumblebee/config.yaml"));
	if (rawConfig !== undefined) {
		let yaml: unknown;
		try {
			yaml = parseYaml(rawConfig) ?? {};
		} catch (e) {
			errors.push(`.bumblebee/config.yml: invalid YAML: ${(e as Error).message.split("\n")[0]}`);
		}
		if (yaml !== undefined) {
			const parsed = RepoConfigSchema.safeParse(yaml);
			if (parsed.success) config = parsed.data;
			else {
				errors.push(
					`.bumblebee/config.yml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
				);
				config = salvage(yaml);
			}
		} else config = { ...config, ai: false };
		// removed options: the schema passes unknown keys through, so say they have no effect instead of ignoring them
		// silently (a schema error would go through salvage() and could turn AI off)
		if (yaml && typeof yaml === "object" && !Array.isArray(yaml)) {
			const y = yaml as Record<string, unknown>;
			if ("models" in y) errors.push(".bumblebee/config.yml: models is not supported (it had no effect); remove it");
			if (y.pipeline === "legacy")
				errors.push(".bumblebee/config.yml: pipeline: legacy was retired; the funnel ran instead. Remove it");
			if (y.lead === true)
				errors.push(".bumblebee/config.yml: lead was retired (the lead pass no longer exists); remove it");
			const sc = y.scanners;
			if (sc && typeof sc === "object" && !Array.isArray(sc))
				for (const name of REMOVED_SCANNERS)
					if (name in sc)
						errors.push(
							`.bumblebee/config.yml: scanners.${name} is not supported (the ${name} scanner was removed); remove it`,
						);
		}
	}
	const checks: CheckDef[] = [];
	const checkFiles = dev ? await devList(".bumblebee/checks") : await listTree(mirror, baseSha, ".bumblebee/checks");
	for (const file of checkFiles) {
		if (!file.endsWith(".md")) continue;
		const text = await read(file);
		if (text === undefined) continue;
		let split: { data: unknown; body: string };
		try {
			split = splitFrontmatter(text);
		} catch (e) {
			errors.push(`${file}: invalid YAML frontmatter: ${(e as Error).message.split("\n")[0]}`);
			continue;
		}
		const { data, body } = split;
		const fm = CheckFrontmatter.safeParse(data);
		if (!fm.success) {
			errors.push(`${file}: ${fm.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
			continue;
		}
		let ruleYaml: string | undefined;
		if (fm.data.rule) {
			const rulePath = fm.data.rule.startsWith("./") ? `.bumblebee/checks/${fm.data.rule.slice(2)}` : fm.data.rule;
			ruleYaml = await read(rulePath);
			if (ruleYaml === undefined) {
				// running it without its rule would silently turn it into a different (LLM) check; keep the definition so
				// runChecks fails it (a blocking one fails the gate)
				errors.push(`${file}: rule file ${fm.data.rule} not found on base; check not run`);
				checks.push({
					...fm.data,
					file,
					instructions: body.trim(),
					invalid: `rule file ${fm.data.rule} not found on base`,
				});
				continue;
			}
		} else if (!fm.data.llm) {
			// `llm: false` means "deterministic", which needs a rule; don't turn it into an LLM check
			errors.push(`${file}: llm: false needs a rule file; check not run`);
			checks.push({ ...fm.data, file, instructions: body.trim(), invalid: "llm: false without a rule file" });
			continue;
		}
		checks.push({ ...fm.data, file, instructions: body.trim(), ...(ruleYaml !== undefined ? { ruleYaml } : {}) });
	}
	const scannerFiles: Record<string, string> = {};
	for (const f of SCANNER_FILES) {
		const t = await showFile(mirror, baseSha, f);
		if (t !== undefined) scannerFiles[f] = t;
	}
	return {
		config,
		configErrors: errors,
		reviewMd: await read(".bumblebee/review.md"),
		learningsMd: await read(".bumblebee/learnings.md"),
		checks,
		ocrRuleJson: await showFile(mirror, baseSha, ".opencodereview/rule.json"),
		scannerFiles,
	};
}

/**
 * An invalid config file: keep every top-level field that validates on its own and default the rest, but fail closed
 * on AI. AI stays enabled only when `ai` itself is present and valid; a repo that opted out with `ai: false` keeps
 * its opt-out even when another field is broken, and an unreadable `ai` means no AI.
 */
function salvage(yaml: unknown): RepoConfig {
	const raw = yaml && typeof yaml === "object" && !Array.isArray(yaml) ? (yaml as Record<string, unknown>) : {};
	const kept: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) if (RepoConfigSchema.safeParse({ [k]: v }).success) kept[k] = v;
	const config = RepoConfigSchema.parse(kept);
	return { ...config, ai: "ai" in kept ? config.ai : false };
}

/** Minimal glob → RegExp (supports **, *, ?, {a,b}). Case-sensitive, matched against repo-relative paths. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const slash = glob[i + 2] === "/";
				re += slash ? "(?:.*/)?" : ".*";
				i += slash ? 2 : 1;
			} else re += "[^/]*";
		} else if (c === "?") re += "[^/]";
		else if (c === "{") {
			const end = glob.indexOf("}", i);
			if (end < 0) {
				re += "\\{"; // unmatched: literal
				continue;
			}
			// each alternative is a glob itself (`{*.ts,src/**}`)
			re += `(?:${glob
				.slice(i + 1, end)
				.split(",")
				.map((s) => globToRegExp(s).source.slice(1, -1))
				.join("|")})`;
			i = end;
		} else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`);
}

export const matchesAny = (path: string, globs: readonly string[]) => globs.some((g) => globToRegExp(g).test(path));

/**
 * `{a,b}` alternatives as separate globs (every brace group, not nested), for tools without brace support: OCR's
 * `--exclude` takes a comma-separated list and no braces, so `{a/**,b/**}` would reach it as two broken patterns.
 */
export function expandBraces(glob: string): string[] {
	const open = glob.indexOf("{");
	const close = open < 0 ? -1 : glob.indexOf("}", open);
	if (close < 0) return [glob];
	const [pre, alts, post] = [glob.slice(0, open), glob.slice(open + 1, close), glob.slice(close + 1)];
	return alts.split(",").flatMap((alt) => expandBraces(`${pre}${alt}${post}`));
}

/**
 * The repo's `exclude` for OCR's `--exclude`: braces expanded; a glob that still holds a comma (a literal comma in a
 * name) can't be expressed there and is left out, and OCR's output is filtered with `matchesAny` afterwards.
 */
export function ocrExcludeArg(exclude: readonly string[]): string[] {
	const globs = exclude.flatMap(expandBraces).filter((g) => g && !g.includes(","));
	return globs.length ? ["--exclude", globs.join(",")] : [];
}
