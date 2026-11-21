/**
 * Secrets in the PR's commit range (merge-base..head), via betterleaks. Config comes from BASE (never the PR);
 * inline `betterleaks:allow` / `gitleaks:allow` comments are ignored (a PR can't allow-list its own leak).
 * Secret values are redacted by the tool and never stored.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../review/finding.ts";
import { redactSecrets } from "../review/redact.ts";
import { POLICIES } from "./policy.ts";
import { exec, type ScanContext, type Scanner, type ScanResult, tail } from "./types.ts";

type Leak = {
	RuleID: string;
	Description: string;
	File: string;
	StartLine: number;
	EndLine: number;
	StartColumn?: number;
	Commit: string;
	Fingerprint: string;
	Attributes?: Record<string, string>;
};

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

		const r = await exec(ctx.bin("betterleaks"), args, { cwd: ctx.scratch, timeoutMs: 300_000, signal: ctx.signal });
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
		let leaks: Leak[] = [];
		try {
			leaks = JSON.parse(await fs.readFile(report, "utf8")) as Leak[];
		} catch (e) {
			return {
				scanner: this.name,
				completion: "tool_failed",
				security: true,
				findings: [],
				durationMs,
				detail: `report unreadable: ${(e as Error).message}`,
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
				blocking: POLICIES.betterleaks!.blocks({ severity: "critical", rule: l.RuleID }),
				meta: { commit: l.Commit, confidence: l.Attributes?.confidence ?? null },
			} satisfies Finding;
		});
		return { scanner: this.name, completion: "ok", security: true, findings, durationMs };
	},
};
