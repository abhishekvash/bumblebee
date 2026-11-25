/**
 * What a local review needs that isn't there, found before anything runs (and before any model is paid for):
 * scanner binaries, the offline OSV database, model logins, OCR, the vendored Claude Code provider, the keys design
 * review uses. Each problem says what goes wrong without it and how to fix it.
 *
 *   error: the review can't do what was asked (AI review with no model to run it): it doesn't start;
 *   warn:  it runs, but part of it is missing; the report says so (a missing security scanner fails the gate closed).
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { ProviderId } from "../config/constants.ts";
import { type Config, hostProcessEnv } from "../config/env.ts";
import { buildRoles, type Role } from "../models/index.ts";
import { ocrMode } from "../review/ocr-review.ts";
import { binResolver, osvDbStatus } from "../scanners/registry.ts";

export type Problem = { level: "error" | "warn"; what: string; fix: string };

const SECURITY_SCANNERS = ["betterleaks", "opengrep", "osv-scanner"] as const;

/** `name` resolved like the scanners resolve it (tools dir, then PATH), or undefined when it is nowhere. */
export function findBin(name: string, toolsDir?: string): string | undefined {
	const bin = binResolver(toolsDir)(name);
	if (bin !== name) return bin;
	// the PATH tools actually run with (absolute entries only), and only something that can run
	for (const dir of hostProcessEnv().sanitizedPath.split(":")) {
		if (!dir) continue;
		const p = join(dir, name);
		if (runnable(p)) return p;
	}
	return undefined;
}

function runnable(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export async function preflight(config: Config, models: MutableModels, o: { ai: boolean }): Promise<Problem[]> {
	const problems: Problem[] = [];
	const disabled = new Set<ProviderId>(config.models.disabledProviders);
	/** Logged in, and not turned off with BB_DISABLE_PROVIDERS. */
	const configured = async (provider: ProviderId) =>
		!disabled.has(provider) && (await models.checkAuth(provider).catch(() => undefined)) !== undefined;
	const tools = config.toolsDir;
	for (const name of SECURITY_SCANNERS)
		if (!findBin(name, tools))
			problems.push({
				level: "warn",
				what: `security scanner \`${name}\` not found: the merge gate fails closed (scanner incomplete)`,
				fix: "install it on PATH, or put it in the checkout's .tools/ (or BB_TOOLS_DIR)",
			});
	const osv = osvDbStatus(config.paths.osvDb);
	if (!osv.ready || osv.stale)
		problems.push({
			level: "warn",
			what: osv.ready
				? `the offline OSV database is ${osv.ageHours}h old: a lockfile change fails the gate`
				: "the offline OSV database is missing: a lockfile change fails the gate",
			fix: "run `node src/cli.ts refresh-osv` (~260 MB)",
		});
	if (!o.ai) return problems;

	// the same chains the review will use (BB_ANTHROPIC_MODE / BB_OPENAI_MODE pick them): usable when any link is
	const roles = buildRoles(config.models);
	const usable = async (role: Role) => {
		for (const ref of roles[role].chain) if (await configured(ref.provider)) return true;
		return false;
	};
	const { anthropicMode, openaiMode } = config.models;
	if (!(await usable("hunt")))
		problems.push({
			level: "error",
			what: `no Opus route (BB_ANTHROPIC_MODE=${anthropicMode}): the hunter, verifier and consolidator can't run`,
			fix:
				anthropicMode === "api"
					? "check ANTHROPIC_API_KEY; or pass --no-ai"
					: anthropicMode === "subscription"
						? "log in to Claude Code (`claude auth login`), or set BB_ANTHROPIC_MODE=api with ANTHROPIC_API_KEY; or pass --no-ai"
						: "log in to Claude Code (`claude auth login`) or set ANTHROPIC_API_KEY; or pass --no-ai",
		});
	if (anthropicMode !== "api" && !existsSync(new URL("../../vendor/pi-claude-code/dist/provider.js", import.meta.url)))
		problems.push({
			level: "warn",
			what: "the Claude Code provider isn't built: the Claude Code login can't be used",
			fix: "run `pnpm build:vendor`",
		});
	const openaiFix =
		openaiMode === "api"
			? "check OPENAI_API_KEY"
			: openaiMode === "subscription"
				? "run `node src/cli.ts login openai-codex`, or set BB_OPENAI_MODE=api with OPENAI_API_KEY"
				: "run `node src/cli.ts login openai-codex`, or set OPENAI_API_KEY";
	if (!(await usable("check")))
		problems.push({
			level: "warn",
			what: `no Sol route (BB_OPENAI_MODE=${openaiMode}): focused checks can't run`,
			fix: openaiFix,
		});
	if (!(await usable("design")))
		problems.push({
			level: "warn",
			what: `design review's provider \`${config.models.designProvider}\` isn't usable: design review can't run`,
			fix: designFix(config.models.designProvider, openaiFix),
		});
	const ocr = findBin("ocr", tools);
	if (!ocr)
		problems.push({
			level: "warn",
			what: "`ocr` not found: the native OCR review (Sol) is skipped and the review isn't full",
			fix: "install OpenCodeReview's `ocr`; then set OPENAI_RESPONSES_API_KEY (API) or run `ocr auth login`",
		});
	// API mode (OPENAI_RESPONSES_API_KEY) needs nothing else; login mode needs OCR's own sign-in
	else if (ocrMode(config.pipeline.ocrApiKey ? { apiKey: config.pipeline.ocrApiKey } : {}) === "login") {
		const status = await ocrAuthStatus(ocr, config.pipeline.ocrHome);
		if (status !== "signed in")
			problems.push({
				level: "warn",
				what:
					status === "signed out"
						? "OCR isn't signed in: the native OCR review (Sol) fails and the review isn't full"
						: "couldn't read OCR's sign-in (`ocr auth status`): the native OCR review may fail",
				fix: "set OPENAI_RESPONSES_API_KEY to run OCR on the API, or run `ocr auth login`",
			});
	}
	if (!config.embed.apiKey)
		problems.push({
			level: "warn",
			what: "OPENAI_API_KEY isn't set: design review runs without the codebase index",
			fix: "set OPENAI_API_KEY",
		});
	if (!config.TYPESAFE_API_KEY)
		problems.push({
			level: "warn",
			what: "TYPESAFE_API_KEY isn't set: design review's triage classifier is unavailable",
			fix: "set TYPESAFE_API_KEY",
		});
	return problems;
}

/** OCR's own sign-in (it exits 0 either way, so the words decide). */
async function ocrAuthStatus(bin: string, home?: string): Promise<"signed in" | "signed out" | "unknown"> {
	const out = await new Promise<string>((resolve) => {
		execFile(
			bin,
			["auth", "status"],
			{ timeout: 15_000, ...(home ? { env: { HOME: home, PATH: hostProcessEnv().path } } : {}) },
			(_err, stdout, stderr) => resolve(`${stdout}${stderr}`),
		);
	});
	if (/not signed in/i.test(out)) return "signed out";
	if (/\(active\)|status:\s*using/i.test(out)) return "signed in";
	return "unknown";
}

/** The fix for an unusable design provider: the vendor's, unless BB_DESIGN_PROVIDER points elsewhere. */
function designFix(provider: ProviderId, openaiFix: string): string {
	return provider === "openai" || provider === "openai-codex"
		? openaiFix
		: `log in to ${provider}, or change BB_DESIGN_PROVIDER`;
}
