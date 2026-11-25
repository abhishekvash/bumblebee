/**
 * Per-repo configuration, always read from the PR's BASE/default commit, so a PR can't weaken its own review:
 *   .bumblebee/config.yml, .bumblebee/review.md, .bumblebee/learnings.md, .bumblebee/checks/*.md (+ their rule files),
 *   .opencodereview/rule.json, and scanner config/ignore files.
 */
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { isRecord, errorMessage } from "../core/errors.ts";
import { must } from "../core/must.ts";
import { listTree, showFile } from "../git/workspace.ts";
import { POLICIES } from "../scanners/policy.ts";

/** Advisory scanners that repos may toggle via `scanners:` in `.bumblebee/config.yml`. Security scanners cannot be toggled. */
export const CONFIGURABLE_SCANNERS = new Set(
	Object.entries(POLICIES)
		.filter(([name, p]) => !p.security && name !== "ast-grep")
		.map(([name]) => name),
);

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

/** Sensitive policy/config paths always surfaced in "Needs human review" (cannot be removed by repo config). */
export const BUILTIN_POLICY_PATHS: readonly string[] = [
	".bumblebee/**",
	".opencodereview/**",
	".github/workflows/**",
	".github/actions/**",
	"CODEOWNERS",
	".github/CODEOWNERS",
	"docs/CODEOWNERS",
	...SCANNER_FILES,
];

/** Default high-impact paths surfaced in "Needs human review" (overridable via `description.humanPaths`). */
export const DEFAULT_HUMAN_PATHS: readonly string[] = [
	"**/auth/**",
	"**/*migration*/**",
	"**/db/migrate/**",
	"**/{infra,terraform,deploy,k8s,helm}/**",
	"**/Dockerfile*",
	".github/dependabot.yml",
];

const DescriptionConfigSchema = z.object({
	enabled: z.boolean().default(true),
	diagram: z.boolean().default(true),
	humanReview: z.boolean().default(true),
	humanPaths: z.array(z.string()).default([...DEFAULT_HUMAN_PATHS]),
	respectCodeowners: z.boolean().default(true),
});

const ConfidenceConfigSchema = z.object({
	show: z.boolean().default(true),
	/** Approve the PR when Merge Confidence is 5/5 and every auto-approval condition holds. Opt-in. */
	autoApprove: z.boolean().default(false),
});

const RepoConfigSchema = z.object({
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
	atlas: z.boolean().default(true),
	// Zod 4 requires `.prefault({})` so inner defaults inside nested objects still apply when omitted.
	description: DescriptionConfigSchema.prefault({}),
	confidence: ConfidenceConfigSchema.prefault({}),
});

const KNOWN_CONFIG_KEYS = new Set(Object.keys(RepoConfigSchema.shape));

export type RepoConfig = {
	readonly enabled: boolean;
	readonly exclude: string[];
	readonly minSeverity: "critical" | "high" | "medium" | "low";
	readonly maxInline?: number;
	readonly scanners: Record<string, boolean>;
	readonly checks: { readonly design?: boolean };
	readonly background?: string;
	readonly ai: boolean;
	readonly atlas: boolean;
	readonly description: {
		readonly enabled: boolean;
		readonly diagram: boolean;
		readonly humanReview: boolean;
		readonly humanPaths: string[];
		readonly respectCodeowners: boolean;
	};
	readonly confidence: {
		readonly show: boolean;
		readonly autoApprove: boolean;
	};
};

function toRepoConfig(raw: z.infer<typeof RepoConfigSchema>): RepoConfig {
	return {
		enabled: raw.enabled,
		exclude: raw.exclude,
		minSeverity: raw.minSeverity,
		...(raw.maxInline !== undefined ? { maxInline: raw.maxInline } : {}),
		scanners: raw.scanners,
		checks: raw.checks.design !== undefined ? { design: raw.checks.design } : {},
		...(raw.background !== undefined ? { background: raw.background } : {}),
		ai: raw.ai,
		atlas: raw.atlas,
		description: {
			enabled: raw.description?.enabled ?? true,
			diagram: raw.description?.diagram ?? true,
			humanReview: raw.description?.humanReview ?? true,
			humanPaths: raw.description?.humanPaths ?? [...DEFAULT_HUMAN_PATHS],
			respectCodeowners: raw.description?.respectCodeowners ?? true,
		},
		confidence: {
			show: raw.confidence?.show ?? true,
			autoApprove: raw.confidence?.autoApprove ?? false,
		},
	};
}

const CheckFrontmatter = z.object({
	name: z.string().min(1),
	paths: z.array(z.string()).min(1),
	severity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
	model: z.enum(["fast", "deep"]).default("fast"),
	blocking: z.boolean().default(false),
	rule: z.string().optional(),
	llm: z.boolean().default(true),
});

export type CheckDef = {
	readonly name: string;
	readonly paths: string[];
	readonly severity: "critical" | "high" | "medium" | "low";
	readonly model: "fast" | "deep";
	readonly blocking: boolean;
	readonly rule?: string;
	readonly llm: boolean;
	readonly file: string;
	readonly instructions: string;
	readonly ruleYaml?: string;
	/** Defined but unusable (missing rule file, `llm: false` without a rule): runChecks fails it, so a blocking one
	 * fails the gate instead of disappearing. */
	readonly invalid?: string;
};

export type BaseConfig = {
	readonly config: RepoConfig;
	readonly configErrors: string[];
	readonly reviewMd?: string;
	readonly learningsMd?: string;
	readonly checks: CheckDef[];
	readonly ocrRuleJson?: string;
	readonly codeowners?: string;
	/** Scanner config files from base, by repo path (e.g. ".gitleaks.toml"). */
	readonly scannerFiles: Record<string, string>;
};

function splitFrontmatter(text: string): { data: unknown; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return { data: {}, body: text };
	const front = must(m[1], "frontmatter capture group missing");
	const body = must(m[2], "frontmatter body capture group missing");
	return { data: parseYaml(front) ?? {}, body };
}

/** The configuration of a repository without `.bumblebee/config.yml`. */
export function defaultRepoConfig(): RepoConfig {
	return toRepoConfig(RepoConfigSchema.parse({}));
}

export async function loadBaseConfig(mirror: string, baseSha: string): Promise<BaseConfig> {
	const errors: string[] = [];
	const read = (path: string) => showFile(mirror, baseSha, path);
	let config = toRepoConfig(RepoConfigSchema.parse({}));
	const rawConfig = (await read(".bumblebee/config.yml")) ?? (await read(".bumblebee/config.yaml"));
	if (rawConfig !== undefined) {
		let yaml: unknown;
		try {
			yaml = parseYaml(rawConfig) ?? {};
		} catch (e: unknown) {
			errors.push(`.bumblebee/config.yml: invalid YAML: ${errorMessage(e).split("\n")[0] ?? ""}`);
		}
		if (yaml !== undefined) {
			// Plain z.object strips unknown keys without triggering salvage() (which would fail-closed AI); unknown keys
			// are reported separately below.
			const parsed = RepoConfigSchema.safeParse(yaml);
			if (parsed.success) config = toRepoConfig(parsed.data);
			else {
				errors.push(
					`.bumblebee/config.yml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
				);
				config = salvage(yaml);
			}
			if (isRecord(yaml)) {
				for (const key of Object.keys(yaml)) {
					if (!KNOWN_CONFIG_KEYS.has(key)) errors.push(`.bumblebee/config.yml: unknown option "${key}"; remove it`);
				}
				if (isRecord(yaml.scanners)) {
					for (const name of Object.keys(yaml.scanners)) {
						if (!CONFIGURABLE_SCANNERS.has(name))
							errors.push(`.bumblebee/config.yml: scanners.${name} is not configurable; remove it`);
					}
				}
			}
		} else config = { ...config, ai: false, atlas: false };
	}
	const checks: CheckDef[] = [];
	const checkFiles = await listTree(mirror, baseSha, ".bumblebee/checks");
	for (const file of checkFiles) {
		if (!file.endsWith(".md")) continue;
		const text = await read(file);
		if (text === undefined) continue;
		let split: { data: unknown; body: string };
		try {
			split = splitFrontmatter(text);
		} catch (e: unknown) {
			errors.push(`${file}: invalid YAML frontmatter: ${errorMessage(e).split("\n")[0] ?? ""}`);
			continue;
		}
		const { data, body } = split;
		const fm = CheckFrontmatter.safeParse(data);
		if (!fm.success) {
			errors.push(`${file}: ${fm.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
			continue;
		}
		const baseCheck = {
			name: fm.data.name,
			paths: fm.data.paths,
			severity: fm.data.severity,
			model: fm.data.model,
			blocking: fm.data.blocking,
			...(fm.data.rule !== undefined ? { rule: fm.data.rule } : {}),
			llm: fm.data.llm,
			file,
			instructions: body.trim(),
		};
		let ruleYaml: string | undefined;
		if (fm.data.rule) {
			const rulePath = fm.data.rule.startsWith("./") ? `.bumblebee/checks/${fm.data.rule.slice(2)}` : fm.data.rule;
			ruleYaml = await read(rulePath);
			if (ruleYaml === undefined) {
				// running it without its rule would silently turn it into a different (LLM) check; keep the definition so
				// runChecks fails it (a blocking one fails the gate)
				errors.push(`${file}: rule file ${fm.data.rule} not found on base; check not run`);
				checks.push({ ...baseCheck, invalid: `rule file ${fm.data.rule} not found on base` });
				continue;
			}
		} else if (!fm.data.llm) {
			// `llm: false` means "deterministic", which needs a rule; don't turn it into an LLM check
			errors.push(`${file}: llm: false needs a rule file; check not run`);
			checks.push({ ...baseCheck, invalid: "llm: false without a rule file" });
			continue;
		}
		checks.push({ ...baseCheck, ...(ruleYaml !== undefined ? { ruleYaml } : {}) });
	}
	const scannerFiles: Record<string, string> = {};
	for (const f of SCANNER_FILES) {
		const t = await showFile(mirror, baseSha, f);
		if (t !== undefined) scannerFiles[f] = t;
	}
	const reviewMd = await read(".bumblebee/review.md");
	const learningsMd = await read(".bumblebee/learnings.md");
	const ocrRuleJson = await showFile(mirror, baseSha, ".opencodereview/rule.json");
	const codeowners =
		(await read(".github/CODEOWNERS")) ?? (await read("CODEOWNERS")) ?? (await read("docs/CODEOWNERS"));
	return {
		config,
		configErrors: errors,
		...(reviewMd !== undefined ? { reviewMd } : {}),
		...(learningsMd !== undefined ? { learningsMd } : {}),
		checks,
		...(ocrRuleJson !== undefined ? { ocrRuleJson } : {}),
		...(codeowners !== undefined ? { codeowners } : {}),
		scannerFiles,
	};
}

function salvageNested(shape: Record<string, z.ZodTypeAny>, raw: Record<string, unknown>): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		const field = shape[k];
		if (field && field.safeParse(v).success) kept[k] = v;
	}
	return kept;
}

/**
 * An invalid config file: keep every top-level field that validates on its own and default the rest, but fail closed
 * on AI. AI stays enabled only when `ai` itself is present and valid; a repo that opted out with `ai: false` keeps
 * its opt-out even when another field is broken, and an unreadable `ai` means no AI.
 */
function salvage(yaml: unknown): RepoConfig {
	const raw = isRecord(yaml) ? yaml : {};
	const kept: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (RepoConfigSchema.safeParse({ [k]: v }).success) {
			kept[k] = v;
		} else if (k === "description" && isRecord(v)) {
			const sub = salvageNested(DescriptionConfigSchema.shape, v);
			if (Object.keys(sub).length > 0) kept[k] = sub;
		} else if (k === "confidence" && isRecord(v)) {
			const sub = salvageNested(ConfidenceConfigSchema.shape, v);
			if (Object.keys(sub).length > 0) kept[k] = sub;
		}
	}
	const config = toRepoConfig(RepoConfigSchema.parse(kept));
	return {
		...config,
		ai: "ai" in kept ? config.ai : false,
		atlas: "atlas" in kept ? config.atlas : false,
		// a broken file may have dropped humanPaths/exclude: never approve on a partly-read policy
		confidence: { ...config.confidence, autoApprove: false },
	};
}

/** Minimal glob → RegExp (supports **, *, ?, {a,b}). Case-sensitive, matched against repo-relative paths. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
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
	const pre = glob.slice(0, open);
	const alts = glob.slice(open + 1, close);
	const post = glob.slice(close + 1);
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
