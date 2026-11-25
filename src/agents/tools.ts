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
import type { Context } from "@earendil-works/chord/context";
import {
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTool,
	type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { z } from "zod";
import { errorCode, errorMessage, isRecord } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import type { AnyRuntime } from "../durable/util.ts";
import { services } from "../runtime.ts";
import { asTool, toolEnv } from "../tooluser.ts";

const run = promisify(execFile);

export const ReportedFindingSchema = z.object({
	path: z.string(),
	startLine: z.number(),
	endLine: z.number(),
	severity: z.enum(["critical", "high", "medium", "low"]),
	category: z.string(),
	title: z.string(),
	body: z.string(),
	suggestion: z.string().optional(),
	confidence: z.enum(["high", "medium", "low"]).optional(),
});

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

function toReportedFinding(f: z.infer<typeof ReportedFindingSchema>): ReportedFinding {
	return {
		path: f.path,
		startLine: f.startLine,
		endLine: f.endLine,
		severity: f.severity,
		category: f.category,
		title: f.title,
		body: f.body,
		...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
		...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
	};
}

export const ReadSpanSchema = z.object({ path: z.string(), start: z.number(), end: z.number() });
export type ReadSpan = z.infer<typeof ReadSpanSchema>;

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
	/** Identifies the turn the results belong to (its requestId), so a long-lived conversation never restores an older turn's. */
	turn?: string;
	/** Told the path of each file read_file opens (live progress; src/review/progress.ts). */
	onRead?: (path: string) => void;
};
const bindings = new Map<ConversationId, Binding>();

/**
 * Durable copy of a binding's results (reports, notes, read spans). Tools write it when they record something, so a
 * phase rerun that reuses a finished conversation (its request is idempotent and the tools don't run again) gets the
 * results back instead of an empty in-memory binding.
 */
const ReviewerStateDoc = defineDoc<{ json: string; turn: string }>({
	kind: "bb.reviewerState",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ json: "", turn: "" }),
	checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 20,
});

const PersistedSchema = z.object({
	findings: z.array(ReportedFindingSchema),
	reported: z.boolean(),
	notes: z.array(z.unknown()),
	calls: z.number(),
	reads: z.array(ReadSpanSchema),
});
type Persisted = Pick<Binding, "findings" | "reported" | "notes" | "calls" | "reads">;

/**
 * Store the binding's results durably (from inside a tool). Serialized inside the commit, so concurrent calls never
 * overwrite a newer state with an older one. `deferred` for read spans (frequent, cheap to lose only on a crash).
 */
export async function persistBinding(api: ToolExecutionApi, context: Context, deferred = false): Promise<void> {
	const b = binding(api.conversationId);
	await api.commit(
		async (tx) => {
			const state: Persisted = {
				findings: b.findings,
				reported: b.reported,
				notes: b.notes,
				calls: b.calls,
				reads: b.reads,
			};
			const d = await tx.doc(ReviewerStateDoc, api.conversationId);
			d.json = JSON.stringify(state);
			d.turn = b.turn ?? "";
		},
		context,
		deferred ? { persistence: { kind: "deferred" } } : undefined,
	);
}

/**
 * Load what an earlier run of the same turn recorded into a fresh binding (call right after `bindReviewer`). `turn` is
 * the requestId of the submission; state from another turn is ignored (and overwritten by this turn's first write).
 */
export async function restoreBinding(
	runtime: Pick<AnyRuntime, "snapshot">,
	conversationId: ConversationId,
	b: Binding,
	turn: string,
	context: Context,
): Promise<void> {
	b.turn = turn;
	const doc = await runtime.snapshot(ReviewerStateDoc, conversationId, context);
	if (!doc?.json || doc.turn !== turn) return;
	const raw: unknown = JSON.parse(doc.json);
	const saved = PersistedSchema.parse(raw);
	b.findings.push(...saved.findings.map(toReportedFinding));
	b.notes.push(...saved.notes);
	b.reads.push(...saved.reads);
	b.calls += saved.calls;
	b.reported ||= saved.reported;
}

/** Bind a conversation to its worktree before submitting to it. */
export function bindReviewer(
	conversationId: ConversationId,
	root: string,
	allowedPaths?: ReadonlySet<string>,
): Binding {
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
export function unbindReviewer(conversationId: ConversationId): Binding | undefined {
	const b = bindings.get(conversationId);
	bindings.delete(conversationId);
	return b;
}
export function bindingOf(conversationId: ConversationId): Binding {
	return binding(conversationId);
}
function binding(conversationId: ConversationId): Binding {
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
	execute: async (args, api, context) => {
		const b = binding(api.conversationId);
		b.calls++;
		b.onRead?.(args.path);
		let p: string;
		try {
			p = contain(b.root, args.path);
		} catch (e: unknown) {
			return text(errorMessage(e));
		}
		let st: Awaited<ReturnType<typeof fs.stat>>;
		try {
			st = await fs.stat(p);
		} catch (e: unknown) {
			const code = errorCode(e);
			if (code === "ENOENT") return text(`${args.path}: file not found`);
			if (code === "EACCES") return text(`${args.path}: permission denied`);
			throw e;
		}
		if (st.isDirectory()) return text(`${args.path} is a directory; use list_files`);
		if (st.size > 2_000_000)
			return text(`${args.path} is ${st.size} bytes, too large for read_file (max 2 MB); search it with grep instead`);
		let raw: string;
		try {
			raw = await fs.readFile(p, "utf8");
		} catch (e: unknown) {
			const code = errorCode(e);
			if (code === "ENOENT") return text(`${args.path}: file not found`);
			if (code === "EISDIR") return text(`${args.path} is a directory; use list_files`);
			if (code === "EACCES") return text(`${args.path}: permission denied`);
			throw e;
		}
		const lines = raw.split("\n");
		const s = Math.max(1, args.startLine ?? 1);
		let e = Math.min(lines.length, args.endLine ?? s + 599, s + 599);
		// only lines that fit the output limit are returned, and only those count as read (for evidence checks)
		const out: string[] = [];
		let size = 0;
		for (let n = s; n <= e; n++) {
			const line = `${n}\t${lines[n - 1] ?? ""}`;
			if (out.length > 0 && size + line.length + 1 > MAX_OUT - 200) {
				e = n - 1;
				break;
			}
			out.push(line);
			size += line.length + 1;
		}
		if (e >= s) {
			b.reads.push({ path: relative(b.root, p), start: s, end: e });
			await persistBinding(api, context, true);
		}
		return text(out.join("\n") + (e < lines.length ? `\n…(${lines.length - e} more lines)` : ""));
	},
});

export const grepTool = defineTool({
	name: "grep",
	description:
		"Search the repository at the reviewed head with ripgrep (regex). Optional glob filter (e.g. '*.ts', 'src/**'). Returns path:line:text.",
	parameters: obj({ pattern: str(), glob: opt(str()), fixedString: opt(lit(true)) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = binding(api.conversationId);
		b.calls++;
		// tracked files only: hidden and gitignored files are searched too (a fresh checkout has nothing untracked)
		const argv = [
			"--no-config",
			"--hidden",
			"--no-ignore",
			"-g",
			"!.git",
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
			const { stdout } = await run(...asTool("rg", argv), {
				cwd: b.root,
				maxBuffer: 16 << 20,
				timeout: 30_000,
				env: toolEnv(),
			});
			return text(stdout || "(no matches)");
		} catch (e: unknown) {
			if (errorCode(e) === 1) return text("(no matches)");
			const stderr = isRecord(e) && typeof e.stderr === "string" ? e.stderr : undefined;
			return text(`grep failed: ${stderr ?? errorMessage(e)}`);
		}
	},
});

export const listFilesTool = defineTool({
	name: "list_files",
	description: "List files under a directory of the repository (git-tracked, max 500).",
	parameters: obj({ dir: opt(str()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = binding(api.conversationId);
		b.calls++;
		let dir: string;
		try {
			dir = contain(b.root, args.dir ?? ".");
		} catch (e: unknown) {
			return text(errorMessage(e));
		}
		try {
			const { stdout } = await run(
				...asTool("git", ["--no-pager", "ls-files", "-z", "--", relative(b.root, dir) || "."]),
				{
					cwd: b.root,
					maxBuffer: 16 << 20,
					timeout: 30_000,
					env: toolEnv(),
				},
			);
			const files = stdout.split("\0").filter(Boolean);
			return text(files.slice(0, 500).join("\n") + (files.length > 500 ? `\n…(${files.length - 500} more)` : ""));
		} catch (e: unknown) {
			const code = errorCode(e);
			const killed = isRecord(e) && e.killed === true;
			if (!killed && (code === "ENOENT" || code === "EACCES" || typeof code === "number")) {
				const stderr = isRecord(e) && typeof e.stderr === "string" ? e.stderr : undefined;
				return text(`list_files failed: ${redactSecrets(stderr ?? errorMessage(e))}`);
			}
			throw e;
		}
	},
});

const severity = union([lit("critical"), lit("high"), lit("medium"), lit("low")]);
export const reportFindingsTool = defineTool({
	name: "report_findings",
	description:
		"Report ALL your findings at once, then stop. Call once (an empty list means no issues); if any finding is rejected nothing is recorded, so fix or drop it and call again. Each finding: path and NEW-file line numbers of the changed code it is about, severity, category, a short title, and a body explaining the problem and the fix.",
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
	execute: async (args, api, context) => {
		const b = binding(api.conversationId);
		const errors: string[] = [];
		const ok: ReportedFinding[] = [];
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
			ok.push({
				path: f.path,
				startLine: f.startLine,
				endLine: f.endLine,
				severity: f.severity,
				category: f.category,
				title: f.title,
				body: f.body,
				...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
				...(f.confidence !== undefined ? { confidence: f.confidence } : {}),
			});
		}
		if (services().config.pipeline.debugReport)
			console.error(`[report] got=${args.findings.length} rejected=${errors.length} ${errors.slice(0, 5).join("; ")}`);
		// a rejected batch records nothing and keeps the turn going, so the reviewer can correct it and resubmit
		if (errors.length)
			return {
				output: [
					{
						type: "text",
						text: `nothing recorded; rejected: ${errors.join("; ")}. Fix or drop these and call report_findings again with the full list.`,
					},
				],
				isError: true,
			};
		b.findings.push(...ok);
		b.reported = true;
		await persistBinding(api, context);
		return { output: [{ type: "text", text: `recorded ${ok.length}` }], control: { terminate: true } };
	},
});

export const ReviewerTools = defineExtension({
	name: "bb.reviewer",
	tools: [readFileTool, grepTool, listFilesTool, reportFindingsTool],
});
