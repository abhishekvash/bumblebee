/**
 * `bumblebee setup`: takes a fresh checkout to a working local review, and repairs one that stopped working. Every step
 * checks first and only does what's missing, so it is safe to re-run.
 *
 * With `yes` it asks nothing and never opens a login: it keeps earlier choices, takes the default for new ones, and
 * reports what still needs a person. That is how a coding agent runs it (see AGENTS.md): it reads `setupReport()`, asks
 * the person in chat, and passes their answers as `use` and `stages`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Config, hostProcessEnv, loadLocalConfig, loadUserEnvFile, userConfigPaths } from "../config/env.ts";
import { findBin } from "../core/bin.ts";
import { errorMessage } from "../core/errors.ts";
import { createHarnessRuntime } from "../harnesses/registry.ts";
import type { HarnessKind } from "../harnesses/types.ts";
import { createBumblebeeModels } from "../models/index.ts";
import { ROOT } from "../runtime.ts";
import { installAgentSkill } from "./agent-skill.ts";
import { loginCodex } from "./login.ts";
import { localRoles, localStatus, refreshLocalOsvDb } from "./preflight.ts";
import { bad, confirm, heading, info, ok, question } from "./prompt.ts";
import { installScanners } from "./scanner-install.ts";
import {
	applyStageSpecs,
	chooseStageModels,
	recommendedConfig,
	showStages,
	stageReport,
	SUBSCRIPTION_IDS,
	type SubscriptionId,
} from "./stage-models.ts";
import { chooseHarnesses, chosenHarnesses, pinnedRoles, unpinRoles } from "./user-harnesses.ts";

type Subscription = {
	readonly kind: HarnessKind;
	readonly label: string;
	/** The vendor CLI. */
	readonly cli: string;
	/** Where to get the CLI, when reviews run through it. */
	readonly install?: string;
	readonly login: () => Promise<void>;
	/** The same, for someone to type. */
	readonly signIn: string;
};

const runInteractive = (cmd: string, args: readonly string[]) => async () => {
	spawnSync(cmd, args, { stdio: "inherit" });
};

/** In order of preference: roles whose subscription someone lacks move to the first one they have. */
const SUBSCRIPTIONS: readonly Subscription[] = [
	{
		kind: "pi-claude-code",
		label: "Claude (Claude Code)",
		cli: "claude",
		install: "https://claude.com/claude-code",
		login: runInteractive("claude", ["auth", "login"]),
		signIn: "claude auth login",
	},
	{
		kind: "pi-codex",
		label: "ChatGPT (Codex)",
		cli: "codex",
		login: () => loginCodex(),
		signIn: "bumblebee login openai-codex",
	},
	{
		kind: "agy",
		label: "Antigravity (Gemini)",
		cli: "agy",
		install: "https://antigravity.google",
		login: runInteractive("agy", ["login"]),
		signIn: "agy login",
	},
];

const hasCli = (name: string) => Boolean(findBin(name, undefined, hostProcessEnv().sanitizedPath));

function runtime(config: Config) {
	return createHarnessRuntime({ config, models: () => createBumblebeeModels(config) });
}

async function chooseSubscriptions(path: string, yes: boolean): Promise<void> {
	const earlier = chosenHarnesses(path);
	if (yes) {
		// signed in or not can't always be told without a model call, so never guess a choice
		if (earlier) ok(`keeping ${path}`);
		else info("no subscriptions chosen yet, so the shared harnesses.yml applies; run `bumblebee setup` to choose");
		return;
	}
	const { harnesses, harnessesConfig } = runtime(loadLocalConfig());
	const ready = async (s: Subscription) =>
		(await harnesses.adapter(s.kind).checkReady(harnessesConfig.harnesses[s.kind])).ok;

	const chosen: Subscription[] = [];
	for (const s of SUBSCRIPTIONS) {
		const suggested = earlier ? earlier.includes(s.kind) : hasCli(s.cli) || (await ready(s));
		if (!(await confirm(`Review with ${s.label}?`, suggested))) continue;
		if (s.install && !hasCli(s.cli)) {
			bad(`\`${s.cli}\` isn't installed. Get it from ${s.install}, then run \`bumblebee setup\` again to add it.`);
			continue;
		}
		if (!(await ready(s))) await s.login();
		chosen.push(s);
	}
	if (chosen.length === 0)
		throw new Error("Bumblebee needs at least one signed-in subscription. Run `bumblebee setup` again.");
	const dropped = chooseHarnesses(
		path,
		chosen.map((s) => s.kind),
	);
	if (dropped.length > 0) info(`back to the recommended model for ${dropped.join(", ")}: its subscription is off`);
	ok(`using ${chosen.map((s) => s.label).join(", ")} (${path})`);
}

/** One real call per model, reported as it goes. */
async function probeModels() {
	info("sending one short message to each model…");
	const { harnesses, harnessesConfig } = runtime(loadLocalConfig());
	const failed = [];
	for (const r of await harnesses.probe(localRoles(harnessesConfig))) {
		if (r.status.ok) ok(`${r.model} answered`);
		else {
			bad(r.status.what);
			failed.push(r);
		}
	}
	return { failed, cfg: harnessesConfig };
}

/** Choices given as flags: save them, then prove they work. */
async function applyChoices(path: string, use: readonly SubscriptionId[] | undefined, stages: readonly string[]) {
	if (use) {
		const dropped = chooseHarnesses(
			path,
			use.map((id) => SUBSCRIPTION_IDS[id]),
		);
		if (dropped.length > 0) info(`back to the recommended model for ${dropped.join(", ")}: its subscription is off`);
	}
	if (stages.length > 0) await applyStageSpecs(path, runtime(loadLocalConfig()).harnesses, stages);
	showStages(runtime(loadLocalConfig()).harnessesConfig, recommendedConfig(path));
	const { failed } = await probeModels();
	for (const s of SUBSCRIPTIONS) {
		if (failed.some((f) => f.harness === s.kind))
			info(`${s.label}: if it isn't signed in, the user runs \`${s.signIn}\``);
	}
	return failed.length === 0;
}

/** What there is to choose from and what's chosen, for `bumblebee setup --list`. */
export async function setupReport() {
	const paths = userConfigPaths();
	const config = loadLocalConfig();
	const { harnesses, harnessesConfig } = runtime(config);
	const chosen = chosenHarnesses(paths.harnesses);
	const subscriptions = await Promise.all(
		Object.entries(SUBSCRIPTION_IDS).map(async ([id, kind]) => {
			const s = SUBSCRIPTIONS.find((x) => x.kind === kind);
			const adapter = harnesses.adapter(kind);
			const entry = harnessesConfig.harnesses[kind];
			const { ok: ready } = await adapter.checkReady(entry);
			const models = ready ? await adapter.listModels?.(entry).catch(() => []) : [];
			return {
				id,
				label: s?.label,
				installed: !s?.install || hasCli(s.cli),
				signedIn: Boolean(models?.length),
				chosen: chosen ? chosen.includes(kind) : null,
				...(s?.install ? { install: s.install } : {}),
				signIn: s?.signIn,
				models: models?.map((m) => m.id) ?? [],
			};
		}),
	);
	return {
		subscriptions,
		stages: stageReport(paths.harnesses, harnessesConfig),
		efforts: ["low", "medium", "high"],
		geminiKey: Boolean(config.embed.apiKey),
		files: { harnesses: paths.harnesses, env: paths.env },
	};
}

/**
 * One real call per model. For one that doesn't answer: go back to the recommended model if the user picked it, else sign
 * in again, else leave its subscription out. False when one still fails.
 */
async function testModels(path: string): Promise<boolean> {
	let { failed, cfg } = await probeModels();
	if (failed.length === 0) return true;

	const recommended = recommendedConfig(path);
	const badPicks = pinnedRoles(path).filter((r) => {
		const { harness, model } = cfg.roles[r];
		const differs = harness !== recommended.roles[r].harness || model !== recommended.roles[r].model;
		return differs && failed.some((f) => f.harness === harness && f.model === model);
	});
	if (badPicks.length > 0 && (await confirm("Use the recommended model where your pick didn't answer?", true))) {
		unpinRoles(path, badPicks);
		({ failed, cfg } = await probeModels());
		if (failed.length === 0) return true;
	}

	const fails = (s: Subscription) => failed.some((f) => f.harness === s.kind);
	let retried = false;
	for (const s of SUBSCRIPTIONS) {
		if (!fails(s) || !(await confirm(`Sign in to ${s.label} again?`, true))) continue;
		await s.login();
		retried = true;
	}
	if (retried) ({ failed, cfg } = await probeModels());
	const left = new Set(SUBSCRIPTIONS.filter(fails).map((s) => s.kind));
	for (const s of SUBSCRIPTIONS) {
		if (!left.has(s.kind)) continue;
		const rest = (chosenHarnesses(path) ?? []).filter((k) => k !== s.kind);
		if (rest.length > 0 && (await confirm(`Review without ${s.label} for now?`, true))) {
			chooseHarnesses(path, rest);
			left.delete(s.kind);
		}
	}
	return left.size === 0;
}

const KEY_LINE = /^(?:GEMINI|GOOGLE)_API_KEY=(.*)$/;

/** Where the active key comes from: one of the env files, else the shell. */
function geminiKeySource(key: string, envPath: string): string {
	const holds = (path: string) =>
		existsSync(path) &&
		readFileSync(path, "utf8")
			.split("\n")
			.some(
				(l) =>
					KEY_LINE.exec(l.trim())?.[1]
						?.trim()
						.replace(/^(["'])(.*)\1$/, "$2") === key,
			);
	return [envPath, join(ROOT, ".env.local"), join(ROOT, ".env")].find(holds) ?? SHELL;
}
const SHELL = "your shell environment";

/** Looks up the two models reviews use, which needs a working key and costs nothing. Undefined when all is well. */
async function geminiKeyProblem(key: string): Promise<string | undefined> {
	const { baseUrl, model, decisionModel } = loadLocalConfig().embed;
	for (const m of [model, decisionModel]) {
		try {
			const res = await fetch(`${baseUrl}/models/${m}`, {
				headers: { "x-goog-api-key": key },
				signal: AbortSignal.timeout(20_000),
			});
			if (!res.ok) return `Google answered HTTP ${res.status} for ${m}`;
		} catch (e: unknown) {
			return `couldn't reach Google to check it: ${errorMessage(e)}`;
		}
	}
	return undefined;
}

function saveGeminiKey(envPath: string, key: string): void {
	mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
	const before = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
	const kept = before.split("\n").filter((l) => l.trim() && !KEY_LINE.test(l.trim()));
	writeFileSync(envPath, `${[...kept, `GEMINI_API_KEY=${key}`].join("\n")}\n`, { mode: 0o600 });
	chmodSync(envPath, 0o600);
	loadUserEnvFile();
	ok(`saved to ${envPath} (only you can read it)`);
}

async function setGeminiKey(envPath: string, yes: boolean): Promise<void> {
	const active = loadLocalConfig().embed.apiKey;
	const source = active ? geminiKeySource(active, envPath) : undefined;
	if (yes) {
		if (source) ok(`set in ${source}`);
		else info("not set (optional): design review runs without codebase similarity search");
		return;
	}

	info("Optional. It lets the design review search the codebase for similar code, to spot duplicates and");
	info("missed reuse. Everything else works without it. Google bills this key, not your subscription.");
	if (active) {
		const problem = await geminiKeyProblem(active);
		if (problem) bad(`the key in ${source} has a problem: ${problem}`);
		else ok(`the key in ${source} works`);
		if (source === SHELL) {
			info("The shell's key always wins, so change it there. Agents started outside your shell may not see it.");
			if (!problem && (await confirm(`Also save it to ${envPath}, so every agent finds it?`, false))) {
				saveGeminiKey(envPath, active);
			}
			return;
		}
	} else {
		info("Create one at https://aistudio.google.com/apikey");
		info(`Paste it here and it's saved to ${envPath}, or add GEMINI_API_KEY=... to that file yourself.`);
	}
	for (;;) {
		const key = await question(
			`  Paste a ${active ? "new " : ""}key (hidden), or Enter to ${active ? "keep it" : "skip"}: `,
			{
				hidden: true,
			},
		);
		if (!key) return info(active ? "kept" : "skipped; run `bumblebee setup` any time to add one");
		if (!/^[\w.-]+$/.test(key)) {
			bad("that doesn't look like an API key");
			continue;
		}
		const problem = await geminiKeyProblem(key);
		if (!problem) {
			ok("the key works");
			return saveGeminiKey(envPath, key);
		}
		bad(problem);
		if (await confirm("Save it anyway?", false)) return saveGeminiKey(envPath, key);
	}
}

/** Returns whether a review can run now. */
export async function runSetup(o: {
	yes: boolean;
	use?: readonly SubscriptionId[];
	stages?: readonly string[];
}): Promise<boolean> {
	const stages = o.stages ?? [];
	const chosenByFlag = o.use !== undefined || stages.length > 0;
	if (!o.yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
		throw new Error("`bumblebee setup` asks questions, so it needs a terminal (coding agents: see AGENTS.md)");
	}
	const paths = userConfigPaths();

	let modelsAnswer = true;
	heading("1/6 Subscriptions");
	if (loadLocalConfig().harnesses.configPath) {
		info("BB_HARNESS_CONFIG is set, so that file decides which models run; leaving it alone");
	} else {
		if (chosenByFlag) modelsAnswer = await applyChoices(paths.harnesses, o.use, stages);
		else await chooseSubscriptions(paths.harnesses, o.yes);
		if (!o.yes) {
			heading("2/6 A model for each stage");
			await chooseStageModels(paths.harnesses, runtime(loadLocalConfig()).harnesses);
			modelsAnswer = await testModels(paths.harnesses);
		}
	}

	heading("3/6 Security scanners");
	for (const s of await installScanners(loadLocalConfig().toolsDir ?? join(ROOT, ".tools"), info)) {
		if (s.status === "failed") bad(`${s.name}: ${s.detail}`);
		else ok(`${s.name} (${s.detail})`);
	}

	heading("4/6 Vulnerability database");
	const config = loadLocalConfig();
	const { osvDb } = await localStatus(config);
	if (osvDb.ready && (o.yes || !osvDb.stale)) ok("ready (reviews refresh it when it gets old)");
	else {
		info("downloading (~260 MB)…");
		const r = await refreshLocalOsvDb(config).catch((e: unknown) => ({ ok: false, detail: errorMessage(e) }));
		if (r.ok) ok("ready (reviews refresh it when it gets old)");
		else bad(`${r.detail}; the first review that needs it tries again`);
	}

	heading("5/6 Gemini API key (optional)");
	await setGeminiKey(paths.env, o.yes);

	heading("6/6 Agent skill");
	for (const s of installAgentSkill()) {
		if (s.linked) ok(`${s.agent}: ${s.path}`);
		else bad(`${s.agent}: ${s.path} is not ours, so it was left alone; remove it and run setup again`);
	}

	const { problems } = await localStatus(loadLocalConfig());
	const blocking = !modelsAnswer || problems.some((p) => p.level === "error");
	// the missing key was already covered in step 5
	const open = problems.filter((p) => !p.what.startsWith("GEMINI_API_KEY"));
	if (!modelsAnswer) {
		open.push({ level: "error", what: "a chosen model didn't answer (step 2)", fix: "run `bumblebee setup` again" });
	}
	const host = hostProcessEnv();
	const binDir = join(host.home, ".local", "bin");
	if (!host.path.split(":").includes(binDir)) {
		open.push({
			level: "warn",
			what: `${binDir} is not on your PATH, so \`bumblebee\` won't be found`,
			fix: 'add  export PATH="$HOME/.local/bin:$PATH"  to your shell profile (~/.zshrc on macOS)',
		});
	}
	heading(blocking ? "Not ready yet:" : open.length ? "Ready, with warnings:" : "Ready.");
	for (const p of open) {
		bad(p.what);
		info(`fix: ${p.fix}`);
	}
	if (!blocking) {
		console.log(
			'\nIn any repository, tell your agent "run bumblebee review", or run `bumblebee` for the interactive view.',
		);
		console.log("New agent sessions pick up the skill. `bumblebee update` gets the latest version.");
	}
	return !blocking;
}
