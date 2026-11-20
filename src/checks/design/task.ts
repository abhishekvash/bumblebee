/**
 * Design check (M7a): triage → design reviewer subagent with design tools → ≤7 findings in the summary's Design
 * section (never inline, never blocking).
 *
 *   design_extract  → jev.py extract (symbols + literals of the changed files)
 *   design_search   → OpenAI-embedding index of the DEFAULT branch (src/index/embed.ts) + rg on literals
 *   design_screen   → jev.py screen --hits (Jev pick-best + pair-screen, composite tiers)
 *
 * Triage and screen use the TS port (jev.ts, M7b; calibration in spikes/m7/calibrate.ts); BB_JEV_IMPL=py falls back to
 * jev.py. Extract still uses jev.py.
 * Triage: Without TYPESAFE_API_KEY the tier is "full" and screening is skipped (jev.py's own
 * no-key fallback); without an index the sweep is "degraded" (rg-only) and says so.
 */
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, configure, defineExtension, defineTool, type Tx } from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { codemodeEnabled, REVIEWER_CODEMODE } from "../../agents/codemode.ts";
import { untrusted } from "../../agents/prompts.ts";
import { RetryLater } from "../../agents/subagent.ts";
import { bindReviewer, grepTool, listFilesTool, readFileTool, unbindReviewer } from "../../agents/tools.ts";
import { commitValue } from "../../durable/util.ts";
import { git } from "../../git/workspace.ts";
import { buildSnapshot, loadSnapshot, search } from "../../index/embed.ts";
import { fitDiff } from "../../review/diff-budget.ts";
import type { Finding } from "../../review/finding.ts";
import type { Prepared } from "../../review/pipeline.ts";
import { ROOT, services } from "../../runtime.ts";
import { Jev } from "./jev.ts";

const run = promisify(execFile);
const DIR = join(ROOT, "src/checks/design");
const JEV = join(DIR, "jev.py");

async function jev(args: string[], cwd: string): Promise<unknown> {
	const { stdout } = await run("python3", ["-I", JEV, ...args, "--repo", cwd], {
		cwd,
		maxBuffer: 64 << 20,
		timeout: 300_000,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: process.env.HOME ?? "/tmp",
			TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY ?? "",
			BB_JEV_QUESTIONS: join(DIR, "jev-questions.json"),
			DESIGN_REVIEW_CACHE: join(services().config.BB_DATA_DIR, "jev-cache"),
		},
	});
	return JSON.parse(stdout);
}

type Binding = {
	worktree: string;
	snapshotDir: string;
	degraded: string | null;
	scratch: string;
	result?: { report: string; findings: DesignFinding[] };
};
type DesignFinding = {
	lens: string;
	path: string;
	line: number;
	title: string;
	principle: string;
	refactoring: string;
	cost: "small" | "medium" | "large";
};
const designBindings = new Map<number, Binding>();

const extractTool = defineTool({
	name: "design_extract",
	description:
		"List exported/top-level symbols (with extents and first lines) and notable string literals in the given changed files.",
	parameters: obj({ files: arr(str()) }),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		const out = await jev(["extract", "--new", ...args.files], b.worktree).catch((e: Error) => ({ error: e.message }));
		return { output: [{ type: "text", text: JSON.stringify(out).slice(0, 40_000) }] };
	},
});

const searchTool = defineTool({
	name: "design_search",
	description:
		"Find existing code on the default branch that does the same job. Give one sentence per behaviour (what the code does), optionally the new symbol's file/start/end so self-hits are removed, and literals to grep. Returns top candidates per sentence with similarity; full text is saved for design_screen.",
	parameters: obj({
		queries: arr(obj({ id: str(), sentence: str(), file: opt(str()), start: opt(int()), end: opt(int()) })),
		literals: opt(arr(str())),
	}),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		const result: Record<string, { file: string; start: number; end: number; p: number; via: string; text: string }[]> =
			{};
		const snap = await loadSnapshot(b.snapshotDir).catch(() => undefined);
		if (snap) {
			const excl = args.queries
				.filter((q) => q.file && q.start && q.end)
				.map((q) => ({ path: q.file!, start: q.start!, end: q.end! }));
			const hits = await search(
				snap,
				args.queries.map((q) => q.sentence),
				15,
				excl,
			);
			for (const [i, q] of args.queries.entries()) {
				result[q.id] = await Promise.all(
					hits[i]!.map(async (h) => ({ ...h, via: "ck", text: await readRange(b.worktree, h.file, h.start, h.end) })),
				);
			}
		}
		const lit: string[] = [];
		for (const l of args.literals ?? []) {
			try {
				const { stdout } = await run("rg", ["--no-config", "-n", "-F", "--max-count", "5", "-e", l, "."], {
					cwd: b.worktree,
					maxBuffer: 8 << 20,
				});
				lit.push(`"${l}":\n${stdout.split("\n").slice(0, 8).join("\n")}`);
			} catch {
				/* no matches */
			}
		}
		await fs.writeFile(join(b.scratch, "hits.json"), JSON.stringify(result));
		const summary = Object.fromEntries(
			Object.entries(result).map(([id, hs]) => [
				id,
				hs.slice(0, 5).map((h) => `${h.file}:${h.start}-${h.end} (${h.p})`),
			]),
		);
		return {
			output: [
				{
					type: "text",
					text: `${snap ? "" : `DEGRADED SWEEP: ${b.degraded ?? "no similarity index for this repo yet"}; only literal grep ran.\n`}${JSON.stringify(summary, null, 1)}${lit.length ? `\n\nLiteral matches:\n${lit.join("\n\n")}` : ""}`,
				},
			],
		};
	},
});

const screenTool = defineTool({
	name: "design_screen",
	description:
		"Screen design_search candidates for one query id against the new code range (FILE:START-END). Returns ranked candidates with tiers strong/review/drop.",
	parameters: obj({ id: str(), newCode: str() }),
	replay: "safe",
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number)!;
		const all = JSON.parse(await fs.readFile(join(b.scratch, "hits.json"), "utf8").catch(() => "{}")) as Record<
			string,
			unknown[]
		>;
		const hitsFile = join(b.scratch, `hits-${args.id.replace(/\W/g, "_")}.json`);
		await fs.writeFile(hitsFile, JSON.stringify(all[args.id] ?? []));
		const out = await jev(["screen", "--new-code", args.newCode, "--hits", hitsFile], b.worktree).catch((e: Error) => ({
			error: e.message,
		}));
		return { output: [{ type: "text", text: JSON.stringify(out).slice(0, 20_000) }] };
	},
});

const submitTool = defineTool({
	name: "submit_design",
	description:
		"Submit the design review: the markdown report (≤7 findings, or a clean verdict) and the structured findings. Call exactly once.",
	parameters: obj({
		report: str(),
		findings: arr(
			obj({
				lens: str(),
				path: str(),
				line: int(),
				title: str(),
				principle: str(),
				refactoring: str(),
				cost: union([lit("small"), lit("medium"), lit("large")]),
			}),
		),
	}),
	execute: async (args, api) => {
		const b = designBindings.get(api.conversationId as number);
		if (b) b.result = { report: args.report, findings: args.findings.slice(0, 7) as DesignFinding[] };
		return { output: [{ type: "text", text: "submitted" }], control: { terminate: true } };
	},
});

/** With code mode on, the model gets codemode + submit_design; scripts call the read/search/screen tools. */
const DESIGN_MODEL_TOOLS = { remove: [readFileTool, grepTool, listFilesTool, extractTool, searchTool, screenTool] };
const DESIGN_CODEMODE_HINT = `\n\n## Tools\nUse the \`codemode\` tool for all reading and searching: one script per step that runs every call you need in parallel\n(\`tools.read_file\`, \`tools.grep\`, \`tools.list_files\`, \`tools.design_extract\`, \`tools.design_search\`, \`tools.design_screen\`),\nprinting only what matters. Call \`submit_design\` directly.`;

export const DesignTools = defineExtension({
	name: "bb.design",
	tools: [readFileTool, grepTool, listFilesTool, extractTool, searchTool, screenTool, submitTool],
});

async function screenWithPort(
	root: string,
	newCode: string,
	hits: { file: string; start: number; end: number; text: string; p?: number }[],
) {
	const m = /^(.*):(\d+)-(\d+)$/.exec(newCode);
	const code = m ? await readRange(root, m[1]!, Number(m[2]), Number(m[3])) : newCode;
	return new Jev(services().models).screen(code, hits);
}

async function readRange(root: string, path: string, start: number, end: number): Promise<string> {
	const t = await fs.readFile(join(root, path), "utf8").catch(() => "");
	return t
		.split("\n")
		.slice(start - 1, end)
		.join("\n")
		.slice(0, 1500);
}

// biome-ignore lint/suspicious/noExplicitAny: runtime generics
type RT = any;
type DesignOutcome = {
	status: "done" | "skipped" | "degraded" | "failed" | "disabled";
	markdown?: string;
	detail?: string;
	findings: Finding[];
};

export async function runDesignCheck(runtime: RT, p: Prepared, context: Context): Promise<DesignOutcome> {
	const s = services();
	const snapshotDir = join(s.config.paths.index, p.repo.replace("/", "__"));
	// 1. triage on the PR diff (jev.py runs in the worktree: base...HEAD)
	const triage: { tier: string; structure?: number; reason?: string } =
		process.env.BB_JEV_IMPL === "py"
			? ((await jev(["triage-diff", "--base", p.mergeBase], p.worktree).catch((e: Error) => ({
					tier: "full",
					reason: e.message,
				}))) as { tier: string; structure?: number; reason?: string })
			: await new Jev(s.models).triage(
					await git(p.mirror, ["diff", "--stat", `${p.mergeBase}..${p.headSha}`]),
					await git(p.mirror, ["diff", "-U0", `${p.mergeBase}..${p.headSha}`]),
				);
	if (triage.tier === "skip")
		return { status: "skipped", detail: `skipped by triage (structure ${triage.structure ?? "?"})`, findings: [] };
	// 2. ensure an index exists (lazy first build of the default branch; later refreshes run on push)
	let degraded: string | null = null;
	if (!existsSync(join(snapshotDir, "current"))) {
		if (!process.env.OPENAI_API_KEY) degraded = "OPENAI_API_KEY not set";
		else {
			const head = (
				await git(p.mirror, ["rev-parse", "refs/bb/base/" + (await baseRefName(p))]).catch(() => p.mergeBase)
			).trim();
			await buildSnapshot(p.mirror, head, snapshotDir, { cacheDir: join(s.config.paths.index, "cache") }).catch(
				(e: Error) => {
					degraded = `index build failed: ${e.message.slice(0, 200)}`;
				},
			);
		}
	}
	// 3. design reviewer subagent(s): one per review area on big PRs, so a large change gets focused structural review
	const pick = await s.admission.pick("design");
	if ("unavailable" in pick) {
		if (pick.retryAt !== undefined) throw new RetryLater(pick.retryAt, pick.unavailable);
		return { status: "failed", detail: pick.unavailable, findings: [] };
	}
	const model = pick.model;
	const thinking = pick.thinking;
	const isSource = (f: string) => /\.(ts|tsx|js|jsx|mjs|py|go)$/.test(f);
	const files = p.deltaPaths.filter(isSource);
	if (files.length === 0) return { status: "skipped", detail: "no source files changed", findings: [] };
	const areas = (
		p.areas && p.areas.areas.length > 1 ? p.areas.areas : [{ name: "the whole change", paths: files, lines: 0 }]
	)
		.map((a) => ({ name: a.name, paths: a.paths.filter(isSource) }))
		.filter((a) => a.paths.length > 0);
	const persona = await fs.readFile(join(DIR, "persona.md"), "utf8");
	const principles = await fs.readFile(join(DIR, "principles.md"), "utf8");
	const results: { name: string; result?: { report: string; findings: DesignFinding[] }; error?: string }[] = [];
	const queue = areas.map((area, i) => ({ area, i }));
	await Promise.all(
		Array.from({ length: Math.min(Number(process.env.BB_DESIGN_PARALLEL ?? 3), queue.length) }, async () => {
			for (let job = queue.shift(); job; job = queue.shift()) results.push(await designArea(job.area, job.i));
		}),
	);
	async function designArea(area: { name: string; paths: string[] }, i: number): Promise<(typeof results)[number]> {
		const scratch = join(p.worktree, "..", `${p.worktree.split("/").pop()}.design-${i}`);
		await fs.mkdir(scratch, { recursive: true });
		const memoKey = areas.length > 1 ? `design:conv:${i}` : "design:conv";
		const conversationId =
			(await runtime.memo(memoKey, context)) ??
			(await runtime.memo(
				memoKey,
				await commitValue(
					runtime,
					async (tx: Tx) => {
						const c = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
						await configure(tx, c.id, {
							model,
							thinkingLevel: thinking,
							extensions: codemodeEnabled() ? [DesignTools, REVIEWER_CODEMODE] : [DesignTools],
							...(codemodeEnabled() ? { modelTools: DESIGN_MODEL_TOOLS } : {}),
							instructions: `${persona}\n\n## Principles\n${principles}${codemodeEnabled() ? DESIGN_CODEMODE_HINT : ""}`,
							cwd: p.worktree,
							maxTurns: 40,
						});
						return c.id as number;
					},
					context,
				),
				context,
			));
		const binding: Binding = { worktree: p.worktree, snapshotDir, degraded, scratch };
		designBindings.set(conversationId as number, binding);
		bindReviewer(conversationId as number, p.worktree);
		try {
			const diff = await git(p.mirror, [
				"diff",
				"--no-color",
				"-M",
				`${p.deltaFrom}..${p.headSha}`,
				"--",
				...area.paths,
			]);
			const others = areas
				.filter((_, j) => j !== i)
				.map(
					(o) =>
						`- ${o.name}: ${o.paths
							.slice(0, 10)
							.map((x) => `\`${x}\``)
							.join(", ")}${o.paths.length > 10 ? `, … (${o.paths.length - 10} more)` : ""}`,
				)
				.join("\n");
			const scope =
				areas.length > 1
					? `This change is large, so its design review is split into ${areas.length} areas. Yours is area ${i + 1}: **${area.name}**. Review the structure of these files in depth; other reviewers cover the other areas, but do look across the boundary for duplication and misplaced responsibilities.\n\nOther areas:\n${others}\n\n`
					: "";
			await s.admission.with(
				model.provider,
				async () => {
					const conv = await runtime.conversation(conversationId as ConversationId, context);
					const sub = await conv.submit(
						{
							type: "input",
							requestId: `design:${p.headSha}:${i}`,
							content: `${scope}Design review of this change (triage tier: ${triage.tier}${triage.tier === "light" ? ": run the Reuse lens only" : ""}).\nChanged source files: ${area.paths.map((f) => `\`${f}\``).join(", ")}\n\n${untrusted("diff", fitDiff(diff, 150_000).text)}`,
						},
						context,
					);
					await sub.wait(context);
				},
				runtime.signal,
			);
			return binding.result
				? { name: area.name, result: binding.result }
				: { name: area.name, error: "ended without submit_design" };
		} catch (e) {
			if (runtime.signal.aborted || e instanceof RetryLater) throw e;
			return { name: area.name, error: (e as Error).message.slice(0, 200) };
		} finally {
			designBindings.delete(conversationId as number);
			unbindReviewer(conversationId as number);
			await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
		}
	}
	const ok = results.filter((r) => r.result);
	if (ok.length === 0)
		return {
			status: "failed",
			detail: results
				.map((r) => `${r.name}: ${r.error}`)
				.join("; ")
				.slice(0, 400),
			findings: [],
		};
	const findings: Finding[] = ok.flatMap((r) =>
		r.result!.findings.map((f) => ({
			origin: { kind: "design" as const },
			rule: `design.${f.lens.toLowerCase()}`,
			path: f.path,
			startLine: f.line,
			endLine: f.line,
			severity: "low" as const,
			category: "design",
			title: f.title,
			body: `${f.principle} → ${f.refactoring} (${f.cost})`,
			blocking: false,
			meta: areas.length > 1 ? { area: r.name } : {},
		})),
	);
	const markdown =
		areas.length > 1
			? ok.map((r) => `#### Area: ${r.name}\n\n${r.result!.report.trim()}`).join("\n\n")
			: ok[0]!.result!.report;
	const failed = results.filter((r) => !r.result);
	const notes = [
		degraded,
		failed.length ? `${failed.length}/${results.length} area(s) failed: ${failed.map((f) => f.name).join(", ")}` : null,
	]
		.filter(Boolean)
		.join("; ");
	return {
		status: notes ? "degraded" : "done",
		markdown: markdown.slice(0, 20_000),
		...(notes ? { detail: notes } : {}),
		findings,
	};
}

async function baseRefName(p: Prepared): Promise<string> {
	const refs = await git(p.mirror, ["for-each-ref", "--format=%(refname)", "refs/bb/base/"]).catch(() => "");
	return refs.split("\n").find(Boolean)?.replace("refs/bb/base/", "") ?? "main";
}
