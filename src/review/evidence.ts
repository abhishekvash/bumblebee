/**
 * Shared by the Opus verifier and hunter: evidence quotes, reach/impact facts, and the severity table.
 *
 * The model reports facts (what triggers the bug, how common that path is, what happens); the harness turns them
 * into a severity, so Opus's tendency to under-rate doesn't decide what gets posted. A quote only counts when it
 * matches text inside a line range that same conversation actually read with read_file.
 */
import { promises as fs } from "node:fs";
import { int, lit, obj, str, union } from "@earendil-works/pi-schema";
import { z } from "zod";
import { contain, type ReadSpan } from "../agents/tools.ts";
import type { Severity } from "../core/finding.ts";

export const REACH_VALUES = ["normal", "specific", "unusual"] as const;
export const IMPACT_VALUES = ["security", "data_loss", "broken", "degraded", "cosmetic"] as const;

export type Reach = (typeof REACH_VALUES)[number];
export type Impact = (typeof IMPACT_VALUES)[number];
export type Evidence = { path: string; startLine: number; endLine: number; quote: string };

export const evidenceSchema = obj({ path: str(), startLine: int(), endLine: int(), quote: str() });
export const reachSchema = union(REACH_VALUES.map((v) => lit(v)));
export const impactSchema = union(IMPACT_VALUES.map((v) => lit(v)));

export const EvidenceZod = z.object({
	path: z.string(),
	startLine: z.number(),
	endLine: z.number(),
	quote: z.string(),
});
export const ReachZod = z.enum(REACH_VALUES);
export const ImpactZod = z.enum(IMPACT_VALUES);

export const FACTS_GUIDE = `reach: normal = on a common user or caller path in the product's default configuration;
specific = needs a particular but realistic sequence, timing or input (double click, slow network, reopening a dialog,
an empty list); unusual = rare environment, misconfiguration or misuse, OR existing code the product doesn't run by
default that this PR isn't adding or changing as its purpose: vendored or third-party copies, existing code nothing
calls, legacy paths kept for compatibility, and dev-only tooling (debug or dry-run commands only the repo's own
developers run). The code this PR adds, or changes as its purpose, is never unusual for that reason (a bulk edit such
as a rename or a formatting pass that only touches vendored or legacy code doesn't make it the PR's purpose): exported
or public API, entry points, CI, release and migration scripts, and code reached through framework dispatch (routes,
handlers, decorators, registries, dependency injection) count as called even when grep finds no caller, and a feature this PR adds behind a
flag is rated as if the flag were on. Before choosing reach, grep for the callers of the code involved and check the
flags or config that enable it; say what you found in the trigger.
impact: security = exposure or bypass, including anything that lets a merge gate, required check, permission or access
control pass without actually running or checking; data_loss = data lost, corrupted or saved wrongly; broken = a feature
doesn't work or gives wrong results; degraded = works, but wrongly timed, duplicated, confusing or slow; cosmetic =
looks or reads wrong only.`;

const TABLE: Record<Impact, Record<Reach, Severity>> = {
	security: { normal: "critical", specific: "high", unusual: "medium" },
	data_loss: { normal: "critical", specific: "high", unusual: "medium" },
	broken: { normal: "high", specific: "medium", unusual: "low" },
	degraded: { normal: "medium", specific: "low", unusual: "low" },
	cosmetic: { normal: "low", specific: "low", unusual: "low" },
};

export function severityOf(reach: Reach | undefined, impact: Impact | undefined): Severity | undefined {
	return reach && impact ? TABLE[impact][reach] : undefined;
}

/**
 * Normalize only transport differences: line endings, indentation and trailing spaces, blank edge lines. Whitespace
 * inside a line is kept, so a quote can't match source text that differs from it (e.g. inside a string literal).
 */
const norm = (s: string) =>
	s
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((l) => l.trim())
		.join("\n")
		.trim();
/** Same limits as read_file: contained in the worktree (no symlink escapes), at most 2 MB. */
async function readContained(root: string, path: string): Promise<string> {
	try {
		const real = await fs.realpath(root);
		const p = contain(real, path);
		const st = await fs.stat(p);
		if (!st.isFile() || st.size > 2_000_000) return "";
		return await fs.readFile(p, "utf8");
	} catch {
		return "";
	}
}
const cleanPath = (p: string) => p.replace(/^\.?\/+/, "");
/** Models often copy read_file's "123\t" line prefixes into quotes. */
const stripLineNumbers = (q: string) =>
	q
		.split("\n")
		.map((l) => l.replace(/^\s*\d+\t/, ""))
		.join("\n");

const stem = (p: string) => (p.split("/").pop() ?? p).replace(/\.[^.]+$/, "");

/**
 * Is `other` plausibly relevant to `claimPath`? The same file, or one of the two mentions the other by name (an
 * import, a component tag, a route). Stops a refutation from quoting real but unrelated code.
 */
export async function related(root: string, claimPath: string, other: string): Promise<boolean> {
	const a = cleanPath(claimPath);
	const b = cleanPath(other);
	if (a === b) return true;
	const [ta, tb] = await Promise.all([readContained(root, a), readContained(root, b)]);
	const mentions = (text: string, s: string) =>
		s.length >= 4 && new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text);
	return mentions(ta, stem(b)) || mentions(tb, stem(a));
}

const CITE_SLACK = 3;

/** Split evidence into quotes that match text the conversation read, and quotes that don't. */
export async function checkQuotes(
	root: string,
	reads: readonly ReadSpan[],
	evidence: readonly Evidence[],
): Promise<{ valid: Evidence[]; invalid: Evidence[] }> {
	const files = new Map<string, string[]>();
	const lines = async (p: string): Promise<string[]> => {
		let cached = files.get(p);
		if (!cached) {
			cached = (await readContained(root, p)).split("\n");
			files.set(p, cached);
		}
		return cached;
	};
	const valid: Evidence[] = [];
	const invalid: Evidence[] = [];
	for (const ev of evidence) {
		const path = cleanPath(ev.path);
		const q = norm(stripLineNumbers(ev.quote));
		// the quote must sit in the lines it cites (a few lines of slack for off-by-some citations), within what was read
		const lo = Math.min(ev.startLine, ev.endLine) - CITE_SLACK;
		const hi = Math.max(ev.startLine, ev.endLine) + CITE_SLACK;
		const spans = reads
			.filter((r) => r.path === path && r.start <= hi && r.end >= lo)
			.map((r) => ({ start: Math.max(r.start, lo), end: Math.min(r.end, hi) }));
		let ok = false;
		// no filesystem access for paths the conversation never read
		if (q.length >= 6 && spans.length > 0) {
			const ls = await lines(path);
			ok = spans.some((s) => norm(ls.slice(s.start - 1, s.end).join("\n")).includes(q));
		}
		(ok ? valid : invalid).push({ ...ev, path });
	}
	return { valid, invalid };
}
