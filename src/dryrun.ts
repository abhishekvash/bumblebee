/**
 * `bumblebee review owner/repo#n --dry-run [--show-prompt] [--no-ai]`
 *
 * Runs the full durable pipeline in-process (MemoryStorage) against a real PR, reading GitHub with a token
 * (GH_TOKEN or `gh auth token`) and CAPTURING every write instead of posting it. Prints findings, the rendered
 * review comments, the sticky summary, and the Check Run. Credentials: BB_CREDENTIALS, else
 * ~/.pi/agent/auth.json used IN PLACE (never copied; OAuth refreshes are written back with a file lock).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { acquireInstanceLock } from "./admin/socket.ts";
import { loadConfig } from "./config/env.ts";
import { parsePrKey } from "./durable/docs.ts";
import { route } from "./durable/router.ts";
import { Workspace } from "./git/workspace.ts";
import { type GitHubPort, type PullInfo, tokenPort } from "./github/client.ts";
import { isBotUser } from "./github/events.ts";
import { log } from "./log.ts";
import { Admission } from "./models/admission.ts";
import { createBumblebeeModels } from "./models/index.ts";
import { setServices } from "./runtime.ts";
import { openHarness, ROOT, scannerSettings } from "./server.ts";
import { prepareDataDir, readableDir } from "./tooluser.ts";

/** Dev tools use the operator's existing pi login in place. */
/** Dry run against a local git repo: `main` is the base, `refs/pull/1/head` the change. Nothing touches GitHub. */
function localPort(l: { dir: string; title: string; body: string }): GitHubPort {
	// absolute: the same path is the mirror's remote, and git fetches from inside the mirror
	const dir = resolve(l.dir);
	const rev = (r: string) =>
		execFileSync("git", ["-C", dir, "rev-parse", "--verify", `${r}^{commit}`], { encoding: "utf8" }).trim();
	const pull: PullInfo = {
		number: 1,
		state: "open",
		merged: false,
		draft: false,
		headSha: rev("refs/pull/1/head"),
		headRef: "review",
		baseSha: rev("main"),
		baseRef: "main",
		author: "local",
		authorType: "User",
		title: l.title,
		body: l.body,
		cloneUrl: dir,
		defaultBranch: "main",
	};
	return new Proxy({} as GitHubPort, {
		get(_t, prop) {
			if (prop === "then") return undefined;
			if (prop === "token") return async () => "";
			if (prop === "pull") return async () => pull;
			if (prop === "listOpenPulls") return async () => [pull];
			if (prop === "permission") return async () => "admin";
			return async () => {
				throw new Error(`local dry run: GitHub ${String(prop)} is not available`);
			};
		},
	});
}

/** GitHub methods a dry run may call on the real client: reads only (writes go through the capturing port). */
const READ_ONLY = new Set([
	"pull",
	"listOpenPulls",
	"permission",
	"listReviewComments",
	"listReviews",
	"listIssueComments",
	"reviewThreads",
	"findCheckRun",
]);

export function devCredentials(): string {
	return process.env.BB_CREDENTIALS ?? join(homedir(), ".pi/agent/auth.json");
}

export type DryRunCapture = { event: string; data: unknown }[];

/**
 * A `--state` file belongs to one review: the PR and the options that shape it (AI on/off, `--at`, local repo). Its
 * unfinished task resumes with the options it was started with, so a rerun with different ones is refused instead of
 * silently ignoring them (e.g. `--no-ai` on a resumed AI review would still send code to models). Also takes an
 * exclusive lock on the state, so two runs never share it.
 */
function guardState(
	state: string,
	prArg: string,
	opts: { noAi: boolean; at?: string; cloneUrl?: string; local?: { dir: string } },
): void {
	const meta = `${state}.run.json`;
	const want = JSON.stringify({
		pr: prArg,
		noAi: opts.noAi,
		at: opts.at ?? null,
		cloneUrl: opts.cloneUrl ?? null,
		local: opts.local ? resolve(opts.local.dir) : null,
	});
	if (existsSync(meta)) {
		const have = readFileSync(meta, "utf8").trim();
		if (have !== want)
			throw new Error(
				`${state} was started with different options (${have}); use a new --state file or the same options`,
			);
	} else writeFileSync(meta, `${want}\n`);
	acquireInstanceLock(`${state}.lock`);
}

export async function dryRun(
	prArg: string,
	opts: {
		showPrompt: boolean;
		noAi: boolean;
		quiet?: boolean;
		/** Review this commit of the PR instead of its current head (it must be reachable from the PR head ref). */
		at?: string;
		/** Fetch from this git URL or local path instead of the PR's clone URL. */
		cloneUrl?: string;
		/** Review a local git repo instead of a GitHub PR: `main` is the base, `refs/pull/1/head` the change. */
		local?: { dir: string; title: string; body: string };
		/**
		 * Keep durable state in this SQLite file instead of memory. Rerunning with the same file resumes an unfinished
		 * review (finished phases, Opus conversations and OCR results are reused) instead of starting over.
		 */
		state?: string;
	},
): Promise<{ capture: DryRunCapture; result: unknown }> {
	const { owner, repo, number } = parsePrKey(prArg);
	if (opts.local && opts.at) throw new Error("--at is not supported with --local (it reviews refs/pull/1/head)");
	if (opts.at && !/^[0-9a-f]{7,40}$/i.test(opts.at)) throw new Error(`--at must be a commit SHA: ${opts.at}`);
	// a per-run data dir (mirrors, worktrees) unless one is configured; ours is removed when the run ends
	const ownDir = process.env.BB_DATA_DIR ? undefined : mkdtempSync(join(tmpdir(), "bb-dry-"));
	const dataDir = process.env.BB_DATA_DIR ?? ownDir!;
	const config = loadConfig({ ...process.env, BB_DATA_DIR: dataDir, BB_CREDENTIALS: devCredentials() });
	const real = opts.local
		? undefined
		: tokenPort(process.env.GH_TOKEN ?? execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim());
	// --at / --cloneUrl: override what pull() reports. Only read methods reach the real client (bound, so its private
	// fields work); anything else (writes, the raw octokit) is refused, so nothing outside the outbox can touch the PR.
	const gh: GitHubPort = opts.local
		? localPort(opts.local)
		: new Proxy(real!, {
				get(target, prop) {
					if (prop === "then") return undefined;
					if (prop === "token")
						// the gh token is for github.com only: a custom clone URL is fetched without it
						return opts.cloneUrl ? async () => "" : target.token.bind(target);
					if (prop === "pull")
						return async (o: string, r: string, n: number) => {
							const p = await target.pull(o, r, n);
							return {
								...p,
								...(opts.at ? { headSha: opts.at } : {}),
								...(opts.cloneUrl ? { cloneUrl: opts.cloneUrl } : {}),
							};
						};
					if (typeof prop === "string" && READ_ONLY.has(prop)) {
						const v = Reflect.get(target, prop, target);
						return typeof v === "function" ? v.bind(target) : v;
					}
					return async () => {
						throw new Error(`dry run: GitHub ${String(prop)} is not allowed`);
					};
				},
			});
	const models = await createBumblebeeModels(config);
	const capture: DryRunCapture = [];
	const settings = { maxReviews: 1, paused: false, debounceMs: 0 };
	// worktrees per run: a configured BB_DATA_DIR must not hand this run an earlier run's checkout of another head
	// (kept with --state, whose resume reuses them)
	mkdirSync(config.paths.worktrees, { recursive: true });
	prepareDataDir(dataDir, {
		db: join(dataDir, "none"),
		private: [],
		readable: [config.paths.mirrors, config.paths.worktrees],
		writable: [join(dataDir, "osv-db"), join(dataDir, "jev-cache")],
	});
	// mkdtemp makes it 0700: open it to the tool user (read-only) when one is configured
	const worktrees = readableDir(mkdtempSync(join(config.paths.worktrees, "dry-")));
	const toolsDir = process.env.BB_TOOLS_DIR ?? (existsSync(join(ROOT, ".tools")) ? join(ROOT, ".tools") : undefined);
	setServices({
		config,
		log,
		models,
		admission: new Admission(models),
		workspace: new Workspace(config.paths.mirrors, worktrees),
		scanners: scannerSettings(config, toolsDir),
		github: () => gh,
		botLogin: "*",
		settings,
		dryRun: { showPrompt: opts.showPrompt, sink: (event, data) => capture.push({ event, data }) },
	});
	if (opts.state) guardState(opts.state, prArg, opts);
	const storage = opts.state ? await openNodeSqliteStorage(opts.state) : new MemoryStorage();
	const harness = await openHarness(storage, models);
	try {
		harness.resume();
		const { PrStateDoc } = await import("./durable/docs.ts");
		const unfinished = opts.state ? (await harness.snapshot(PrStateDoc, prArg, ctx))?.active?.taskId : undefined;
		if (unfinished) {
			if (!opts.quiet) console.error(`resuming unfinished review task ${unfinished} from ${opts.state}`);
			const settled = await harness.waitForTask(unfinished as never, ctx);
			return { capture, result: settled.state.outcome };
		}
		return { capture, result: await review() };
	} finally {
		await harness.close(ctx).catch(() => undefined);
		if (!opts.state) {
			await new Workspace(config.paths.mirrors, worktrees).prune(-1).catch(() => undefined);
			rmSync(ownDir ?? worktrees, { recursive: true, force: true });
		}
	}

	async function review(): Promise<unknown> {
		const p = await gh.pull(owner, repo, number);
		if (opts.at && !opts.local) {
			// --at must be a commit of the PR: an ancestor of (or equal to) the PR head
			const { isAncestor } = await import("./git/workspace.ts");
			const ws = new Workspace(config.paths.mirrors, worktrees);
			const real_ = await real!.pull(owner, repo, number);
			const mirror = await ws.fetch(`${owner}/${repo}`, p.cloneUrl, await gh.token().catch(() => undefined), [
				`+refs/pull/${number}/head:refs/bb/pr/${number}`,
			]);
			if (!(await isAncestor(mirror, opts.at, real_.headSha)))
				throw new Error(`--at ${opts.at} is not a commit of ${prArg} (not reachable from its head)`);
		}
		const out = await route(
			harness,
			`dry-${Date.now()}`,
			{
				type: "pr",
				action: "opened",
				snap: {
					installationId: 0,
					pr: prArg,
					owner,
					repo,
					number,
					headSha: p.headSha,
					baseSha: p.baseSha,
					baseRef: p.baseRef,
					author: p.author,
					authorIsBot: isBotUser({ login: p.author, type: p.authorType }) || opts.noAi,
					draft: false,
					title: p.title,
					body: p.body,
				},
			},
			settings,
			ctx,
		);
		const taskId = (await harness.snapshot((await import("./durable/docs.ts")).PrStateDoc, prArg, ctx))?.active?.taskId;
		if (!taskId) throw new Error(`no review started: ${JSON.stringify(out)}`);
		const settled = await harness.waitForTask(taskId as never, ctx);
		return settled.state.outcome;
	}
}
