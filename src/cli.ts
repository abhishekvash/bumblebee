/**
 * bumblebee CLI. Talks to the running server over unix sockets; never opens the storage itself.
 *
 *   bumblebee status
 *   bumblebee login openai-codex
 *   bumblebee review <owner/repo#n> --dry-run [--show-prompt]   (M2)
 */
import { createInterface } from "node:readline/promises";
import { runLogin } from "./admin/login.ts";
import { callAdmin } from "./admin/socket.ts";
import { loadConfig } from "./config/env.ts";

const config = loadConfig();
const [command, ...args] = process.argv.slice(2);
const loginSocket = config.paths.adminSocket.replace(/admin\.sock$/, "login.sock");

async function main(): Promise<void> {
	switch (command) {
		case "status": {
			console.log(JSON.stringify(await callAdmin(config.paths.adminSocket, "status"), null, 2));
			return;
		}
		case "login": {
			const provider = args[0];
			if (!provider) throw new Error("usage: bumblebee login <provider>   (e.g. openai-codex)");
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				await runLogin(loginSocket, provider, {
					print: (e) => {
						if (e.type === "auth_url") console.log(`\nOpen this URL to sign in:\n  ${e.url}\n${e.instructions ?? ""}`);
						else if (e.type === "device_code")
							console.log(`\nGo to ${e.verificationUri} and enter code: ${e.userCode}\n`);
						else console.log(String(e.message ?? JSON.stringify(e)));
					},
					ask: async (p) => {
						if (p.type === "select") {
							const options = p.options as { id: string; label: string }[];
							for (const [i, o] of options.entries()) console.log(`  ${i + 1}. ${o.label}`);
							const n = Number(await rl.question(`${p.message} [1-${options.length}]: `));
							return options[n - 1]?.id ?? options[0]!.id;
						}
						return rl.question(`${p.message} `);
					},
				});
				console.log(`✓ logged in to ${provider}`);
			} finally {
				rl.close();
			}
			return;
		}
		default:
			console.log("usage: bumblebee <status|login <provider>|review <owner/repo#n> --dry-run>");
			process.exitCode = command ? 1 : 0;
	}
}

main().catch((e: unknown) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
