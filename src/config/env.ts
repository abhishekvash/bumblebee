import { readFileSync } from "node:fs";
import { z } from "zod";

/** Reads `NAME`, or the contents of the file at `NAME_FILE` (Docker secrets). */
function secret(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const file = env[`${name}_FILE`];
	if (file) return readFileSync(file, "utf8").trim();
	return env[name];
}

const Env = z.object({
	BB_DATA_DIR: z.string().default("/data"),
	BB_PORT: z.coerce.number().int().default(3000),
	BB_HOST: z.string().default("0.0.0.0"),
	BB_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "silent"]).default("info"),
	BB_MAX_REVIEWS: z.coerce.number().int().min(1).default(4),
	BB_DEBOUNCE_MS: z.coerce.number().int().min(0).default(60_000),
	BB_RECONCILE_MS: z.coerce
		.number()
		.int()
		.min(60_000)
		.default(15 * 60_000),
	BB_PAUSED: z
		.string()
		.optional()
		.transform((v) => v === "1" || v === "true"),
	// "*" (treat every author as the bot) is a dry-run convenience; the server refuses it (see server.ts)
	BB_BOT_LOGIN: z.string().default("bumblebee[bot]"),
	BB_COMMAND: z.string().default("@bumblebee"),
	GITHUB_APP_ID: z.string().optional(),
	GITHUB_PRIVATE_KEY: z.string().optional(),
	GITHUB_WEBHOOK_SECRET: z.string().optional(),
	TYPESAFE_API_KEY: z.string().optional(),
});

export type Config = z.infer<typeof Env> & {
	readonly paths: {
		readonly db: string;
		readonly mirrors: string;
		readonly worktrees: string;
		readonly auth: string;
		readonly credentials: string;
		readonly index: string;
		readonly atlas: string;
		readonly adminSocket: string;
	};
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = Env.parse({
		...env,
		GITHUB_PRIVATE_KEY: secret(env, "GITHUB_PRIVATE_KEY"),
		GITHUB_WEBHOOK_SECRET: secret(env, "GITHUB_WEBHOOK_SECRET"),
		TYPESAFE_API_KEY: secret(env, "TYPESAFE_API_KEY"),
	});
	const d = parsed.BB_DATA_DIR;
	return {
		...parsed,
		paths: {
			db: `${d}/bumblebee.sqlite`,
			mirrors: `${d}/mirrors`,
			worktrees: `${d}/worktrees`,
			auth: `${d}/auth`,
			// BB_CREDENTIALS points dev tools at an existing pi auth file (used in place, never copied)
			credentials: env.BB_CREDENTIALS ?? `${d}/auth/pi-auth.json`,
			index: `${d}/index`,
			atlas: `${d}/atlas`,
			adminSocket: `${d}/run/admin.sock`,
		},
	};
}

/** Fails fast when the server is started without GitHub App credentials. */
export function requireGitHub(config: Config): { appId: string; privateKey: string; webhookSecret: string } {
	const { GITHUB_APP_ID: appId, GITHUB_PRIVATE_KEY: privateKey, GITHUB_WEBHOOK_SECRET: webhookSecret } = config;
	if (!appId || !privateKey || !webhookSecret) {
		throw new Error("GITHUB_APP_ID, GITHUB_PRIVATE_KEY(_FILE) and GITHUB_WEBHOOK_SECRET(_FILE) are required");
	}
	return { appId, privateKey, webhookSecret };
}
