/**
 * Reviewer tools. Read-only, realpath-contained to the review worktree (symlinks escaping it are refused),
 * bounded output. No bash, no writes. `report_findings` collects structured findings into a per-conversation sink.
 *
 * The worktree root and findings sink are looked up per conversation (subagent conversations are created per
 * review run), via `bindReviewer()`.
 */
import { execFile } from "node:child_process";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";

const run = promisify(execFile);

export type ReportedFinding = {
	path: string;
	startLine: number;
	endLine: number;
	severity: "critical" | "high" | "medium" | "low";
	category: string;
	title: string;
	body: string;
	suggestion?: string;
	confidence?: "high" | "medium" | "low";
};

type Binding = {
	root: string;
	findings: ReportedFinding[];
	reported: boolean;
	allowedPaths?: ReadonlySet<string>;
	notes: unknown[];
	/** read_file/grep/list_files calls, direct or from code mode scripts. */
	calls: number;
	/** Line ranges read with read_file (for checking evidence quotes). */
	reads: ReadSpan[];
};
export type ReadSpan = { path: string; start: number; end: number };
const bindings = new Map<number, Binding>();

/** Bind a conversation to its worktree before submitting to it. */
export function bindReviewer(conversationId: number, root: string, allowedPaths?: ReadonlySet<string>): Binding {
	const b: Binding = {
		root: realpathSync(root),
		findings: [],
		reported: false,
		...(allowedPaths ? { allowedPaths } : {}),
		notes: [],
		calls: 0,
		reads: [],
	};
	bindings.set(conversationId, b);
	return b;
}
export function unbindReviewer(conversationId: number): Binding | undefined {
	const b = bindings.get(conversationId);
	bindings.delete(conversationId);
	return b;
}
export function bindingOf(conversationId: number): Binding {
	return binding(conversationId);
}
function binding(conversationId: number): Binding {
	const b = bindings.get(conversationId);
	if (!b) throw new Error("tool called outside a bound review conversation");
	return b;
}

/** Resolve a repo-relative path inside root; refuse escapes (incl. via symlinks). */
export function contain(root: string, path: string): string {
	const abs = resolve(root, path.replace(/^\/+/, ""));
	const real = existsSync(abs) ? realpathSync(abs) : abs;
	if (real !== root && !real.startsWith(root + sep)) throw new Error(`path escapes the repository: ${path}`);
	return real;
}

const MAX_OUT = 40_000;
const clip = (s: string) =>
	s.length > MAX_OUT ? `${s.slice(0, MAX_OUT)}\n…[truncated ${s.length - MAX_OUT} chars]` : s;
const text = (t: string) => ({ output: [{ type: "text" as const, text: clip(t) }] });

export const readFileTool = defineTool({
	name: "read_file",
	description:
		"Read a file of the repository at the reviewed head. Lines are numbered. Use startLine/endLine for large files (max 600 lines per call).",
	parameters: obj({ path: str(), startLine: opt(int()), endLine: opt(int()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = binding(api.conversationId as number);
		b.calls++;
		const p = contain(b.root, args.path);
		const st = await fs.stat(p);
		if (st.isDirectory()) return text(`${args.path} is a directory; use list_files`);
		if (st.size > 2_000_000) return text(`${args.path} is ${st.size} bytes; read a line range`);
		const lines = (await fs.readFile(p, "utf8")).split("\n");
		const s = Math.max(1, args.startLine ?? 1);
		const e = Math.min(lines.length, args.endLine ?? s + 599, s + 599);
		b.reads.push({ path: relative(b.root, p), start: s, end: e });
		return text(
			lines
				.slice(s - 1, e)
				.map((l, i) => `${s + i}\t${l}`)
				.join("\n") + (e < lines.length ? `\n…(${lines.length - e} more lines)` : ""),
		);
	},
});

export const grepTool = defineTool({
	name: "grep",
	description:
		"Search the repository at the reviewed head with ripgrep (regex). Optional glob filter (e.g. '*.ts', 'src/**'). Returns path:line:text.",
	parameters: obj({ pattern: str(), glob: opt(str()), fixedString: opt(lit(true)) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = binding(api.conversationId as number);
		b.calls++;
		const argv = [
			"--no-config",
			"--line-number",
			"--no-heading",
			"--color=never",
			"--max-count",
			"50",
			"--max-columns",
			"300",
			...(args.fixedString ? ["-F"] : []),
			...(args.glob ? ["-g", args.glob] : []),
			"-e",
			args.pattern,
			".",
		];
		try {
			const { stdout } = await run("rg", argv, { cwd: b.root, maxBuffer: 16 << 20, timeout: 30_000 });
			return text(stdout || "(no matches)");
		} catch (e) {
			const err = e as { code?: number; stdout?: string; stderr?: string };
			if (err.code === 1) return text("(no matches)");
			return text(`grep failed: ${err.stderr ?? String(e)}`);
		}
	},
});

export const listFilesTool = defineTool({
	name: "list_files",
	description: "List files under a directory of the repository (git-tracked, max 500).",
	parameters: obj({ dir: opt(str()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = binding(api.conversationId as number);
		b.calls++;
		const dir = contain(b.root, args.dir ?? ".");
		const { stdout } = await run("git", ["--no-pager", "ls-files", "--", relative(b.root, dir) || "."], {
			cwd: b.root,
			maxBuffer: 16 << 20,
		});
		const files = stdout.split("\n").filter(Boolean);
		return text(files.slice(0, 500).join("\n") + (files.length > 500 ? `\n…(${files.length - 500} more)` : ""));
	},
});

const severity = union([lit("critical"), lit("high"), lit("medium"), lit("low")]);
export const reportFindingsTool = defineTool({
	name: "report_findings",
	description:
		"Report ALL your findings at once, then stop. Call exactly once (an empty list means no issues). Each finding: path and NEW-file line numbers of the changed code it is about, severity, category, a short title, and a body explaining the problem and the fix.",
	parameters: obj({
		findings: arr(
			obj({
				path: str(),
				startLine: int(),
				endLine: int(),
				severity,
				category: str(),
				title: str(),
				body: str(),
				suggestion: opt(str()),
				confidence: opt(union([lit("high"), lit("medium"), lit("low")])),
			}),
		),
	}),
	execute: async (args, api) => {
		const b = binding(api.conversationId as number);
		const errors: string[] = [];
		for (const f of args.findings) {
			try {
				contain(b.root, f.path);
			} catch {
				errors.push(`${f.path}: outside repository`);
				continue;
			}
			if (b.allowedPaths && !b.allowedPaths.has(f.path)) {
				errors.push(`${f.path}: not one of the files under review`);
				continue;
			}
			if (f.startLine < 1 || f.endLine < f.startLine) {
				errors.push(`${f.path}: invalid line range ${f.startLine}-${f.endLine}`);
				continue;
			}
			b.findings.push(f as ReportedFinding);
		}
		b.reported = true;
		if (process.env.BB_DEBUG_REPORT)
			console.error(
				`[report] got=${args.findings.length} kept=${args.findings.length - errors.length} ${errors.slice(0, 5).join("; ")}`,
			);
		return {
			output: [
				{
					type: "text",
					text: errors.length
						? `recorded ${args.findings.length - errors.length}; rejected: ${errors.join("; ")}`
						: `recorded ${args.findings.length}`,
				},
			],
			control: { terminate: true },
		};
	},
});

export const ReviewerTools = defineExtension({
	name: "bb.reviewer",
	tools: [readFileTool, grepTool, listFilesTool, reportFindingsTool],
});
