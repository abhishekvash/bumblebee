/**
 * Shared by the Opus verifier and hunter: evidence quotes, reach/impact facts, and the severity table.
 *
 * The model reports facts (what triggers the bug, how common that path is, what happens); the harness turns them
 * into a severity, so Opus's tendency to under-rate doesn't decide what gets posted. A quote only counts when it
 * matches text inside a line range that same conversation actually read with read_file.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { int, lit, obj, str, union } from "@earendil-works/pi-schema";
import type { Severity } from "../review/finding.ts";
import type { ReadSpan } from "./tools.ts";

export type Reach = "normal" | "specific" | "unusual";
export type Impact = "security" | "data_loss" | "broken" | "degraded" | "cosmetic";
export type Evidence = { path: string; startLine: number; endLine: number; quote: string };

export const evidenceSchema = obj({ path: str(), startLine: int(), endLine: int(), quote: str() });
export const reachSchema = union([lit("normal"), lit("specific"), lit("unusual")]);
export const impactSchema = union([lit("security"), lit("data_loss"), lit("broken"), lit("degraded"), lit("cosmetic")]);

export const FACTS_GUIDE = `reach: normal = on a common user or caller path; specific = needs a particular but realistic
sequence, timing or input (double click, slow network, reopening a dialog, an empty list); unusual = rare environment,
misconfiguration or misuse.
impact: security = exposure or bypass; data_loss = data lost, corrupted or saved wrongly; broken = a feature doesn't
work or gives wrong results; degraded = works, but wrongly timed, duplicated, confusing or slow; cosmetic = looks or
reads wrong only.`;

const TABLE: Record<Impact, Record<Reach, Severity>> = {
	security: { normal: "critical", specific: "high", unusual: "medium" },
	data_loss: { normal: "critical", specific: "high", unusual: "medium" },
	broken: { normal: "high", specific: "medium", unusual: "low" },
	degraded: { normal: "medium", specific: "medium", unusual: "low" },
	cosmetic: { normal: "low", specific: "low", unusual: "low" },
};

export function severityOf(reach: Reach | undefined, impact: Impact | undefined): Severity | undefined {
	return reach && impact ? TABLE[impact][reach] : undefined;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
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
	const read = (p: string) => fs.readFile(join(root, p), "utf8").catch(() => "");
	const [ta, tb] = await Promise.all([read(a), read(b)]);
	const mentions = (text: string, s: string) =>
		s.length >= 4 && new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text);
	return mentions(ta, stem(b)) || mentions(tb, stem(a));
}

/** Split evidence into quotes that match text the conversation read, and quotes that don't. */
export async function checkQuotes(
	root: string,
	reads: readonly ReadSpan[],
	evidence: readonly Evidence[],
): Promise<{ valid: Evidence[]; invalid: Evidence[] }> {
	const files = new Map<string, string[]>();
	const lines = async (p: string) => {
		if (!files.has(p)) files.set(p, (await fs.readFile(join(root, p), "utf8").catch(() => "")).split("\n"));
		return files.get(p)!;
	};
	const valid: Evidence[] = [];
	const invalid: Evidence[] = [];
	for (const ev of evidence) {
		const path = cleanPath(ev.path);
		const q = norm(stripLineNumbers(ev.quote));
		const spans = reads.filter((r) => r.path === path);
		let ok = false;
		if (q.length >= 6) {
			const ls = await lines(path);
			ok = spans.some((s) => norm(ls.slice(s.start - 1, s.end).join("\n")).includes(q));
		}
		(ok ? valid : invalid).push({ ...ev, path });
	}
	return { valid, invalid };
}
