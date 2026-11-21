/**
 * OCR (alibaba/open-code-review) delegation mode: OCR selects reviewable files and resolves rule groups; our
 * subagents do the LLM review. Explicit refs, and the rule file comes from BASE (`--rule`), never the PR head.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { ocrExcludeArg } from "../config/repo-config.ts";
import { exec, tail } from "../scanners/types.ts";

export type OcrPreview = {
	merge_base: string;
	reviewable_files: { path: string; status: string; insertions: number; deletions: number }[];
	excluded_files: { path: string; status: string; exclude_reason: string }[];
};
export type OcrRuleGroup = { group_id: number; source: string; pattern: string; files: string[]; rule: string };

export async function ocrPlan(a: {
	bin: string;
	worktree: string;
	from: string;
	to: string;
	baseRuleJson?: string;
	exclude: readonly string[];
	scratch: string;
	signal?: AbortSignal;
}): Promise<{ preview: OcrPreview; groups: OcrRuleGroup[] }> {
	const common = ["--repo", a.worktree, "--from", a.from, "--to", a.to, "--format", "json"];
	if (a.baseRuleJson !== undefined) {
		const p = join(a.scratch, "ocr-rule.json");
		await fs.writeFile(p, a.baseRuleJson);
		common.push("--rule", p);
	} else {
		// prevent OCR from loading a PR-modified .opencodereview/rule.json: point at an empty rule file
		const p = join(a.scratch, "ocr-rule-empty.json");
		await fs.writeFile(p, JSON.stringify({ rules: [] }));
		common.push("--rule", p);
	}
	common.push(...ocrExcludeArg(a.exclude));
	const sig = a.signal ? { signal: a.signal } : {};
	const pv = await exec(a.bin, ["delegate", "preview", ...common], { cwd: a.worktree, timeoutMs: 120_000, ...sig });
	a.signal?.throwIfAborted();
	if (pv.code !== 0) throw new Error(`ocr delegate preview failed: ${pv.spawnError ?? tail(pv.stderr || pv.stdout)}`);
	const preview = JSON.parse(pv.stdout) as OcrPreview | null;
	if (!preview || !Array.isArray(preview.reviewable_files))
		throw new Error("ocr delegate preview returned no file list");
	const files = preview.reviewable_files.filter((f) => f.status !== "deleted").map((f) => f.path);
	if (files.length === 0) return { preview, groups: [] };
	// `--`: PR filenames are positional data even when they start with a dash
	const rl = await exec(a.bin, ["delegate", "rule", ...common, "--", ...files], {
		cwd: a.worktree,
		timeoutMs: 120_000,
		...sig,
	});
	a.signal?.throwIfAborted();
	if (rl.code !== 0) throw new Error(`ocr delegate rule failed: ${rl.spawnError ?? tail(rl.stderr || rl.stdout)}`);
	const groups = (JSON.parse(rl.stdout) as { groups?: unknown } | null)?.groups;
	const valid = (g: unknown): g is OcrRuleGroup => {
		const x = g as Partial<OcrRuleGroup> | null;
		return (
			!!x &&
			typeof x.group_id === "number" &&
			typeof x.rule === "string" &&
			Array.isArray(x.files) &&
			x.files.every((f) => typeof f === "string")
		);
	};
	if (!Array.isArray(groups) || !groups.every(valid)) throw new Error("ocr delegate rule returned no valid groups");
	return { preview, groups };
}

/** Split rule groups into batches of ≤ maxFiles files, keeping each batch within one rule group. */
export function batchGroups(
	groups: readonly OcrRuleGroup[],
	maxFiles = 8,
): { id: string; rule: string; files: string[] }[] {
	const out: { id: string; rule: string; files: string[] }[] = [];
	for (const g of groups) {
		for (let i = 0; i < g.files.length; i += maxFiles)
			out.push({ id: `g${g.group_id}-${i / maxFiles}`, rule: g.rule, files: g.files.slice(i, i + maxFiles) });
	}
	return out;
}
