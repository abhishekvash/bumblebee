/**
 * The part of `bumblebee setup` that picks a model for each stage of a review. It shows what each stage does and the
 * recommended model; Enter accepts them all. Only stages that differ from the recommendation are written down, so the
 * rest keep following it.
 */
import { existsSync } from "node:fs";
import { errorMessage } from "../core/errors.ts";
import { loadHarnessesConfig, resolveRole } from "../harnesses/config.ts";
import type { HarnessRunner } from "../harnesses/runner.ts";
import type { HarnessesConfig, HarnessKind, RoleName } from "../harnesses/types.ts";
import { bad, info, ok, question } from "./prompt.ts";
import { chosenHarnesses, pinnedRoles, pinRoles, type RoleChoice, unpinRoles } from "./user-harnesses.ts";

type Stage = {
	/** For `--stage` and `--list`. */
	readonly id: string;
	readonly name: string;
	readonly does: string;
	readonly roles: readonly [RoleName, ...RoleName[]];
};

const STAGES: readonly Stage[] = [
	{
		id: "planner",
		name: "Planner",
		does: "groups a big diff into related parts; small diffs skip it",
		roles: ["plan_group"],
	},
	{ id: "reviewer1", name: "Reviewer 1", does: "reads the diff and looks for bugs", roles: ["precision"] },
	{
		id: "reviewer2",
		name: "Reviewer 2",
		does: "does the same on its own; a different model catches more",
		roles: ["hunt"],
	},
	{ id: "design", name: "Design", does: "judges structure, reuse and fit with the codebase", roles: ["design"] },
	{
		id: "verifier",
		name: "Verifier",
		does: "tries to disprove every finding, so use a strong model",
		roles: ["verify"],
	},
	{ id: "editor", name: "Editor", does: "merges duplicates and ranks what's left", roles: ["consolidate"] },
	{
		id: "checks",
		name: "Custom checks",
		does: "runs a repository's own .bumblebee/checks, if any",
		roles: ["check", "check_deep"],
	},
];

const EFFORTS = ["low", "medium", "high"] as const;

/** What a stage runs on without the user's own picks. */
export const recommendedConfig = (path: string): HarnessesConfig =>
	loadHarnessesConfig(undefined, existsSync(path) ? path : undefined, { pins: false });

function current(cfg: HarnessesConfig, role: RoleName): RoleChoice {
	const r = resolveRole(cfg, role);
	return { harness: r.harness, model: r.model ?? "default", effort: r.effort };
}
const same = (a: RoleChoice, b: RoleChoice) => a.harness === b.harness && a.model === b.model && a.effort === b.effort;

const VENDOR: Record<HarnessKind, string> = {
	"pi-claude-code": "Claude",
	"pi-codex": "ChatGPT",
	agy: "Antigravity",
};

/** Short names for flags and `--list`. */
export const SUBSCRIPTION_IDS = { claude: "pi-claude-code", chatgpt: "pi-codex", antigravity: "agy" } as const;
export type SubscriptionId = keyof typeof SUBSCRIPTION_IDS;
export const isSubscriptionId = (s: string): s is SubscriptionId => Object.hasOwn(SUBSCRIPTION_IDS, s);
const idOf = (kind: HarnessKind) =>
	Object.keys(SUBSCRIPTION_IDS)
		.filter(isSubscriptionId)
		.find((id) => SUBSCRIPTION_IDS[id] === kind) ?? kind;

/** As `--stage` takes it: `claude/claude-opus-5-6@high`. */
const spec = (c: RoleChoice) => `${idOf(c.harness)}/${c.model}@${c.effort}`;

export const stageReport = (path: string, cfg: HarnessesConfig) => {
	const recommended = recommendedConfig(path);
	return STAGES.map((s) => ({
		stage: s.id,
		does: s.does,
		current: spec(current(cfg, s.roles[0])),
		recommended: spec(current(recommended, s.roles[0])),
	}));
};

/**
 * Apply `--stage` values: `<stage>=<subscription>/<model>[@effort]`, or `<stage>=recommended`. All are checked, against
 * the models the account really has, before any is saved.
 */
export async function applyStageSpecs(path: string, harnesses: HarnessRunner, specs: readonly string[]): Promise<void> {
	const recommended = recommendedConfig(path);
	const use = chosenHarnesses(path);
	const pins = new Map<RoleName, RoleChoice>();
	const unpin: RoleName[] = [];
	for (const text of specs) {
		const [, id, value = ""] = /^([^=]+)=(.+)$/.exec(text) ?? [];
		const stage = STAGES.find((s) => s.id === id);
		if (!stage) throw new Error(`--stage ${text}: expected one of ${STAGES.map((s) => s.id).join(", ")}, then =`);
		if (value === "recommended") {
			unpin.push(...stage.roles);
			continue;
		}
		const [, sub = "", model = "", effortText = "high"] = /^([^/]+)\/([^@]+)(?:@(.+))?$/.exec(value) ?? [];
		const effort = EFFORTS.find((e) => e === effortText);
		if (!isSubscriptionId(sub) || !effort) {
			throw new Error(`--stage ${text}: expected <claude|chatgpt|antigravity>/<model>@<low|medium|high>`);
		}
		const harness = SUBSCRIPTION_IDS[sub];
		if (use && !use.includes(harness)) throw new Error(`--stage ${text}: ${sub} isn't one of the chosen subscriptions`);
		const models = (await harnesses.adapter(harness).listModels?.(harnesses.config.harnesses[harness])) ?? [];
		if (!models.some((m) => m.id === model)) {
			throw new Error(
				`--stage ${text}: ${sub} offers ${models.map((m) => m.id).join(", ") || "no models (signed in?)"}`,
			);
		}
		for (const role of stage.roles) {
			const pick = { harness, model, effort };
			if (same(pick, current(recommended, role))) unpin.push(role);
			else pins.set(role, pick);
		}
	}
	unpinRoles(path, unpin);
	pinRoles(path, pins);
}

const describe = (c: RoleChoice) => `${c.model} (${VENDOR[c.harness]}, ${c.effort})`;

export function showStages(cfg: HarnessesConfig, recommended: HarnessesConfig): void {
	for (const s of STAGES) {
		const c = current(cfg, s.roles[0]);
		const mark = same(c, current(recommended, s.roles[0])) ? "" : "  ← your pick";
		console.log(`    ${s.name.padEnd(14)} ${describe(c)}${mark}`);
		console.log(`    ${"".padEnd(14)} ${s.does}`);
	}
}

type Option = { readonly harness: HarnessKind; readonly model: string };

/** Numbered across subscriptions, so one short answer picks both. */
async function listOptions(harnesses: HarnessRunner, use: readonly HarnessKind[]): Promise<Option[]> {
	const lists = await Promise.all(
		use.map(async (kind) => {
			const adapter = harnesses.adapter(kind);
			try {
				return { kind, models: (await adapter.listModels?.(harnesses.config.harnesses[kind])) ?? [] };
			} catch (e: unknown) {
				return { kind, models: [], error: errorMessage(e) };
			}
		}),
	);
	const options: Option[] = [];
	for (const l of lists) {
		console.log(`\n    ${VENDOR[l.kind]}`);
		if (l.error) bad(`couldn't list its models: ${l.error.slice(0, 200)}`);
		for (const m of l.models) {
			options.push({ harness: l.kind, model: m.id });
			console.log(`    ${String(options.length).padStart(4)}  ${m.label.padEnd(26)} ${m.id}`);
		}
	}
	return options;
}

/** `4` or `4 medium`; undefined when it's neither. */
function parsePick(answer: string, options: readonly Option[]): RoleChoice | undefined {
	const [n, effortText = "high", ...extra] = answer.toLowerCase().split(/\s+/);
	const option = /^\d+$/.test(n ?? "") ? options[Number(n) - 1] : undefined;
	const effort = EFFORTS.find((e) => e === effortText);
	return option && effort && extra.length === 0 ? { ...option, effort } : undefined;
}

async function pickStage(stage: Stage, now: RoleChoice, options: readonly Option[]): Promise<RoleChoice | undefined> {
	console.log(`\n    ${stage.name}: ${stage.does}`);
	for (;;) {
		const answer = await question(`    number, or Enter for ${describe(now)}: `);
		if (!answer) return undefined;
		const pick = parsePick(answer, options);
		if (pick) return pick;
		bad(`type a number from 1 to ${options.length}, with an effort if you like: "3" or "3 medium" (low, medium, high)`);
	}
}

/** `path` is the user's harnesses file, with their subscriptions already chosen. */
export async function chooseStageModels(path: string, harnesses: HarnessRunner): Promise<void> {
	const recommended = recommendedConfig(path);
	const cfg = harnesses.config;
	const stageRoles = STAGES.flatMap((s) => s.roles);
	const picked = pinnedRoles(path).some((r) => stageRoles.includes(r));
	info(
		picked
			? "Each stage of a review runs on its own model. Yours now:"
			: "Each stage of a review runs on its own model. Recommended:",
	);
	console.log("");
	showStages(cfg, recommended);
	console.log("");

	let answer: string;
	do {
		answer = (
			await question(`  Enter to keep these, c to choose per stage${picked ? ", r for the recommended ones" : ""}: `)
		).toLowerCase();
	} while (answer && answer !== "c" && !(picked && answer === "r"));
	if (!answer) return ok(picked ? "keeping your picks" : "using the recommended models");
	if (answer === "r") {
		unpinRoles(path, stageRoles);
		return ok("back to the recommended models");
	}

	const options = await listOptions(harnesses, chosenHarnesses(path) ?? []);
	if (options.length === 0) return bad("no models to choose from, so nothing changed");
	console.log('\n    Add an effort after the number for a faster or cheaper stage, e.g. "3 medium". Default: high.');

	const pins = new Map<RoleName, RoleChoice>();
	const unpin: RoleName[] = [];
	const final = new Map<RoleName, RoleChoice>();
	for (const s of STAGES) {
		const now = current(cfg, s.roles[0]);
		const pick = await pickStage(s, now, options);
		final.set(s.roles[0], pick ?? now);
		if (!pick) continue;
		for (const role of s.roles) {
			if (same(pick, current(recommended, role))) unpin.push(role);
			else pins.set(role, pick);
		}
	}
	unpinRoles(path, unpin);
	pinRoles(path, pins);
	ok(`saved to ${path}`);
	if (final.get("precision")?.model === final.get("hunt")?.model) {
		info("Both reviewers use the same model. That works, but two different ones catch more.");
	}
}
