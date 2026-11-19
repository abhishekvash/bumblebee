/**
 * M0 step 2: run ONE real review turn through pi-durable on a provider and record tokens, cost, wall time,
 * tool calls and (for claude-code) CLI spawns.
 *
 *   node spikes/auth/measure.ts <codex|claude> <repoDir> <commit>
 *
 * Codex creds come from a FileCredentialStore copy of ~/.pi/agent/auth.json (never written back).
 * claude-code uses the local `claude` login through a spawn-counting wrapper.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
	AssistantEntry,
	configure,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
	UsageDoc,
} from "@earendil-works/pi-durable";
import { arr, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { FileCredentialStore } from "../../src/models/credential-store.ts";
import { createClaudeCodeProvider } from "../../vendor/pi-claude-code/dist/provider.js";

const [which, repoArg, commit] = process.argv.slice(2) as ["codex" | "claude", string, string];
const repo = realpathSync(resolve(repoArg));
const SPAWN_LOG = "/tmp/bb-claude-spawns.log";

function git(...args: string[]): string {
	return execFileSync("git", ["-C", repo, "--no-pager", ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
}

/** Realpath containment: refuse anything that resolves outside the repo (symlink escapes included). */
function contained(path: string): string {
	const abs = resolve(repo, path);
	const real = existsSync(abs) ? realpathSync(abs) : abs;
	if (real !== repo && !real.startsWith(repo + sep)) throw new Error(`path escapes repository: ${path}`);
	return real;
}

const findings: unknown[] = [];
let toolCalls = 0;

const readFile = defineTool({
	name: "read_file",
	description: "Read a file from the repository at the reviewed commit. Optional 1-based line range.",
	parameters: obj({ path: str(), startLine: opt(int()), endLine: opt(int()) }),
	execute: async (args) => {
		toolCalls++;
		contained(args.path);
		const text = git("show", `${commit}:${args.path}`);
		const lines = text.split("\n");
		const s = Math.max(1, args.startLine ?? 1);
		const e = Math.min(lines.length, args.endLine ?? s + 399);
		const body = lines
			.slice(s - 1, e)
			.map((l, i) => `${s + i}\t${l}`)
			.join("\n");
		return { output: [{ type: "text", text: body }] };
	},
});

const grepTool = defineTool({
	name: "grep",
	description: "Search the repository at the reviewed commit (git grep, fixed string).",
	parameters: obj({ pattern: str() }),
	execute: async (args) => {
		toolCalls++;
		let out = "";
		try {
			out = git("grep", "-n", "-F", "--", args.pattern, commit);
		} catch {
			out = "(no matches)";
		}
		return { output: [{ type: "text", text: out.slice(0, 20_000) }] };
	},
});

const severity = union([lit("critical"), lit("high"), lit("medium"), lit("low")]);
const reportFindings = defineTool({
	name: "report_findings",
	description: "Report ALL review findings at once when done. Call exactly once.",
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
			}),
		),
	}),
	execute: async (args) => {
		toolCalls++;
		findings.push(...args.findings);
		return { output: [{ type: "text", text: `recorded ${args.findings.length}` }], control: { terminate: true } };
	},
});

async function main(): Promise<void> {
	const models = createModels({
		credentials: (() => {
			const tmp = "/tmp/bb-measure-auth.json";
			copyFileSync(join(homedir(), ".pi/agent/auth.json"), tmp);
			return new FileCredentialStore(tmp);
		})(),
	});
	let modelRef: { provider: string; modelId: string };
	if (which === "codex") {
		models.setProvider(openaiCodexProvider());
		modelRef = { provider: "openai-codex", modelId: "gpt-6.1-sol" };
	} else {
		rmSync(SPAWN_LOG, { force: true });
		process.env.PI_CLAUDE_CODE_COMMAND = resolve("spikes/auth/claude-counter.sh");
		process.env.BB_REAL_CLAUDE = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
		models.setProvider(createClaudeCodeProvider());
		await models.refresh({ providers: ["claude-code"] });
		const available = models.getModels("claude-code").map((m) => m.id);
		const pick = available.find((id) => /sonnet/.test(id)) ?? available[0];
		if (!pick) throw new Error(`no claude-code models: ${available}`);
		modelRef = { provider: "claude-code", modelId: pick };
	}

	const registry = createRegistry();
	const ext = defineExtension({ name: "review", tools: [readFile, grepTool, reportFindings] });
	registry.install(ext);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	const root = await harness.root(ctx, {
		agent: {
			model: modelRef,
			thinkingLevel: "medium",
			instructions:
				"You are a precise code reviewer. Review ONLY the diff given. Use read_file/grep for context. " +
				"Report correctness, security and robustness issues with severity >= medium; no style nits. " +
				"Finish by calling report_findings exactly once (empty list if none).",
		},
	});
	void configure;

	const diff = git("show", "--no-ext-diff", "--no-color", "--format=%H%n%s%n%b", commit);
	const started = Date.now();
	const submission = await root.submit(
		{ type: "input", content: `Review this commit.\n\n<diff>\n${diff}\n</diff>` },
		ctx,
	);
	const settled = await submission.wait(ctx);
	const wallMs = Date.now() - started;
	const usage = await harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, ctx);
	const spawns = which === "claude" && existsSync(SPAWN_LOG) ? readFileSync(SPAWN_LOG, "utf8").trim().split("\n") : [];
	const result = {
		provider: modelRef.provider,
		model: modelRef.modelId,
		commit,
		diffBytes: diff.length,
		status: settled.status,
		wallSeconds: Math.round(wallMs / 1000),
		toolCalls,
		findings: findings.length,
		claudeSpawns: which === "claude" ? spawns.length : undefined,
		claudeGenerationSpawns: which === "claude" ? spawns.filter((l) => / -p | -p$|--print/.test(l)).length : undefined,
		usage,
	};
	console.log(JSON.stringify(result, null, 2));
	console.log(JSON.stringify(findings, null, 2).slice(0, 3000));
	void AssistantEntry;
	await harness.close(ctx);
}

await main();
