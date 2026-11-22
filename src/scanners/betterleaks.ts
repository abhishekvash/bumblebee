/**
 * Secrets in the PR's commit range (merge-base..head), via betterleaks. Config comes from BASE (never the PR);
 * inline `betterleaks:allow` / `gitleaks:allow` comments are ignored (a PR can't allow-list its own leak).
 * Secret values are redacted by the tool and never stored.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { errorMessage } from "../core/errors.ts";
import type { Finding } from "../core/finding.ts";
import { redactSecrets } from "../core/redact.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

const LeakSchema = z.object({
	RuleID: z.string(),
	Description: z.string(),
	File: z.string(),
	StartLine: z.number(),
	EndLine: z.number(),
	StartColumn: z.number().nullish(),
	Commit: z.string(),
	Fingerprint: z.string(),
	Attributes: z.record(z.string(), z.unknown()).nullish(),
});
const LeaksSchema = z.array(LeakSchema);
type Leak = z.infer<typeof LeakSchema>;

export function parseBetterleaksReport(raw: unknown): Leak[] | undefined {
	const parsed = LeaksSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

export const betterleaks: Scanner = {
	name: "betterleaks",
	security: true,
	applies: () => true,
	async run(ctx: ScanContext): Promise<ScanResult> {
		const t0 = Date.now();
		const report = join(ctx.scratch, "betterleaks.json");
		const args = [
			"git",
			ctx.mirror,
			// --diff-merges=remerge: also scan what a merge commit itself introduced (conflict resolutions), which the plain
			// patch log omits, without dropping side-branch commits
			`--log-opts=${ctx.mergeBase}..${ctx.headSha} --diff-merges=remerge`,
			"--report-format",
			"json",
			"--report-path",
			report,
			"--redact",
			"--no-banner",
			"--exit-code",
			"3",
			"--ignore-gitleaks-allow",
		];
		const cfg = ctx.baseFiles[".betterleaks.toml"] ?? ctx.baseFiles[".gitleaks.toml"];
		if (cfg !== undefined) {
			const p = join(ctx.scratch, "betterleaks.toml");
			await fs.writeFile(p, cfg);
			args.push("--config", p);
		}
		// ignore file from base only; point at an empty dir otherwise so a PR-added ignore file is not picked up
		const ignoreDir = join(ctx.scratch, "betterleaks-ignore");
		await fs.mkdir(ignoreDir, { recursive: true });
		const ignore = ctx.baseFiles[".betterleaksignore"] ?? ctx.baseFiles[".gitleaksignore"];
		if (ignore !== undefined) await fs.writeFile(join(ignoreDir, ".gitleaksignore"), ignore);
		args.push("--gitleaks-ignore-path", ignoreDir);

		const r = await exec(ctx.bin("betterleaks"), args, {
			cwd: ctx.scratch,
			timeoutMs: 300_000,
			...(ctx.signal ? { signal: ctx.signal } : {}),
		});
		const durationMs = Date.now() - t0;
		if (r.spawnError)
			return {
				scanner: this.name,
				completion: "tool_failed",
				security: true,
				findings: [],
				durationMs,
				detail: r.spawnError,
			};
		if (r.code !== 0 && r.code !== 3)
			return {
				scanner: this.name,
				completion: "tool_failed",
				security: true,
				findings: [],
				durationMs,
				detail: `exit ${r.code}: ${redactSecrets(tail(r.stderr, 300))}`,
			};
		let leaks: Leak[];
		try {
			const raw: unknown = JSON.parse(await fs.readFile(report, "utf8"));
			leaks = LeaksSchema.parse(raw);
		} catch (e: unknown) {
			return {
				scanner: this.name,
				completion: "tool_failed",
				security: true,
				findings: [],
				durationMs,
				detail: `report unreadable: ${errorMessage(e)}`,
			};
		}
		// identity: rule + file + line + a hash of the commit that introduced it. Two different secrets that land on the
		// same line in different commits stay distinct, so a waiver covers exactly one leak (a rebase that rewrites the
		// commit gives the leak a new identity; for secrets that is the safe direction)
		// two matches of one rule on one line in one commit are distinct leaks: number the repeats
		const seen = new Map<string, number>();
		const findings: Finding[] = leaks.map((l) => {
			const base = `${l.RuleID}:${l.File}:${l.Fingerprint.split(":").slice(-1)[0] ?? l.StartLine}:${l.Commit}`;
			const n = (seen.get(base) ?? 0) + 1;
			seen.set(base, n);
			return {
				origin: { kind: "scanner", tool: "betterleaks" },
				rule: l.RuleID,
				path: l.File,
				startLine: l.StartLine,
				endLine: l.EndLine,
				severity: "critical",
				category: "secret",
				title: `Secret detected: ${l.RuleID}`,
				body: `${l.Description}\n\nIntroduced in commit \`${l.Commit.slice(0, 10)}\`. **Rotate this credential**: removing it from the branch does not remove it from git history. If it is a false positive, a maintainer can waive it with \`@bumblebee waive <fp> <reason>\`.`,
				anchorText: n > 1 ? `${base}:${l.StartColumn ?? ""}#${n}` : base,
				blocking: POLICIES.betterleaks.blocks({ severity: "critical", rule: l.RuleID }),
				meta: {
					commit: l.Commit,
					confidence: typeof l.Attributes?.confidence === "string" ? l.Attributes.confidence : null,
				},
			} satisfies Finding;
		});
		return { scanner: this.name, completion: "ok", security: true, findings, durationMs };
	},
};
