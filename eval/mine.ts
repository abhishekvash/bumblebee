/**
 * Mine golden cases from local repos (bug-introducing commit → known buggy lines), SZZ-style:
 *   1. fix commits: message matches fix|bug|crash|race|leak|null|undefined, small (≤ 4 code files, ≤ 80 changed lines)
 *   2. for each line the fix DELETED or CHANGED, `git blame <fix>^` → the commit that introduced it
 *   3. the introducing commit becomes the case's "PR" (diff: intro^..intro); the buggy lines are those blamed lines
 *      that still exist at `intro` (new-file coordinates)
 *   4. keep cases where the introducing commit is moderately sized (≤ 25 files, ≤ 1500 changed lines)
 *
 *   node eval/mine.ts <repoDir> <maxCases> > eval/cases/<repo>.json
 */
import { execFileSync } from "node:child_process";

const [repo, maxArg] = process.argv.slice(2) as [string, string];
const max = Number(maxArg ?? 15);
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "--no-pager", ...a], { encoding: "utf8", maxBuffer: 256 << 20 });
const CODE = /\.(ts|tsx|js|jsx|py|go)$/;
const SKIP = /(^|\/)(tests?|__tests__|spec|migrations|fixtures|e2e)\/|\.(test|spec)\.|\.d\.ts$|generated|lock/;

type Case = {
	id: string;
	repo: string;
	introSha: string;
	fixSha: string;
	fixSubject: string;
	buggy: { path: string; lines: number[] }[];
	introFiles: number;
	introLines: number;
};

const fixes = git("log", "--no-merges", "-i", "-E", "--grep=fix|bug|crash|race|leak|null|undefined|wrong|incorrect|broken", "--format=%H%x09%s", "-n", "800")
	.trim()
	.split("\n")
	.filter((l) => /^[0-9a-f]{40}\t/.test(l))
	.map((l) => l.split("\t") as [string, string]);

const cases: Case[] = [];
const seenIntro = new Set<string>();
for (const [fix, subject] of fixes) {
	if (cases.length >= max) break;
	if (/typo|lint|format|rename|readme|docs?\b|copy|wording|test(s)?\b|bump|deps?\b/i.test(subject)) continue;
	let numstat: string[];
	try {
		numstat = git("show", "--numstat", "--format=", fix).trim().split("\n").filter(Boolean);
	} catch {
		continue;
	}
	const files = numstat.map((l) => l.split("\t")).filter(([, , p]) => p && CODE.test(p) && !SKIP.test(p));
	const changed = files.reduce((s, [a, d]) => s + Number(a) + Number(d), 0);
	if (files.length === 0 || files.length > 6 || changed > 150 || changed < 2) continue;
	// lines deleted/changed by the fix, in parent coordinates
	const blamed = new Map<string, Map<string, number[]>>(); // introSha → path → lines
	for (const [, , path] of files) {
		const diff = git("diff", "-U0", "--no-color", `${fix}^`, fix, "--", path!);
		for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
			const start = Number(m[1]);
			const count = m[2] === undefined ? 1 : Number(m[2]);
			if (count === 0) continue;
			let blame = "";
			try {
				blame = git("blame", "--porcelain", "-L", `${start},${start + count - 1}`, `${fix}^`, "--", path!);
			} catch {
				continue;
			}
			// porcelain: "<sha> <orig_line> <final_line> [n]" header lines
			for (const h of blame.matchAll(/^([0-9a-f]{40}) (\d+) (\d+)(?: \d+)?$/gm)) {
				const sha = h[1]!;
				const origLine = Number(h[2]);
				const byPath = blamed.get(sha) ?? new Map<string, number[]>();
				const arr = byPath.get(path!) ?? [];
				arr.push(origLine);
				byPath.set(path!, arr);
				blamed.set(sha, byPath);
			}
		}
	}
	// pick the introducing commit that contributed the most blamed lines
	const best = [...blamed.entries()].sort((a, b) => [...b[1].values()].flat().length - [...a[1].values()].flat().length)[0];
	if (!best) continue;
	const [intro, byPath] = best;
	if (seenIntro.has(intro)) continue;
	let parents: string[];
	try {
		parents = git("rev-list", "--parents", "-n", "1", intro).trim().split(" ").slice(1);
	} catch {
		continue;
	}
	if (parents.length !== 1) continue; // root or merge commit
	const introStat = git("show", "--numstat", "--format=", intro).trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
	const introCode = introStat.filter(([, , p]) => p && CODE.test(p) && !SKIP.test(p));
	const introLines = introCode.reduce((s, [a, d]) => s + (Number(a) || 0) + (Number(d) || 0), 0);
	if (introCode.length === 0 || introCode.length > 30 || introLines > 2000) continue;
	// the blamed lines must be lines ADDED by the intro commit (orig line numbers are intro-file coordinates)
	const buggy: Case["buggy"] = [];
	for (const [path, lines] of byPath) {
		const added = new Set<number>();
		let diff = "";
		try {
			diff = git("diff", "-U0", "--no-color", `${intro}^`, intro, "--", path);
		} catch {
			continue;
		}
		for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
			const s = Number(m[1]);
			const c = m[2] === undefined ? 1 : Number(m[2]);
			for (let i = 0; i < c; i++) added.add(s + i);
		}
		const hit = [...new Set(lines)].filter((l) => added.has(l)).sort((a, b) => a - b);
		if (hit.length) buggy.push({ path, lines: hit });
	}
	if (buggy.length === 0) continue;
	seenIntro.add(intro);
	cases.push({ id: `${repo.split("/").pop()}-${intro.slice(0, 8)}`, repo, introSha: intro, fixSha: fix, fixSubject: subject, buggy, introFiles: introCode.length, introLines });
}
process.stdout.write(`${JSON.stringify(cases, null, 2)}\n`);
console.error(`mined ${cases.length} case(s) from ${fixes.length} fix commits`);
