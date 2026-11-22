/**
 * bumblebee CLI. Talks to the running server over unix sockets; never opens the storage itself.
 *
 *   bumblebee status
 *   bumblebee refresh-osv
 *   bumblebee login <provider>
 */
import { createInterface } from "node:readline/promises";
import { runLogin } from "./admin/login.ts";
import { callAdmin } from "./admin/socket.ts";
import { ADMIN_DEFAULTS } from "./config/constants.ts";
import { cliPaths } from "./config/env.ts";
import { errorMessage } from "./core/errors.ts";
import { redactSecrets } from "./core/redact.ts";

const [command, ...args] = process.argv.slice(2);

async function main(): Promise<void> {
	const sockets = cliPaths();
	switch (command) {
		case "status": {
			console.log(JSON.stringify(await callAdmin(sockets.adminSocket, "status"), null, 2));
			return;
		}
		case "refresh-osv": {
			const r = await callAdmin(sockets.adminSocket, "refresh-osv", undefined, ADMIN_DEFAULTS.osvRefreshCallTimeoutMs);
			console.log(r.detail);
			process.exitCode = r.ok ? 0 : 1;
			return;
		}
		case "login": {
			const provider = args[0];
			if (!provider) throw new Error("usage: bumblebee login <provider>   (e.g. openai-codex)");
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				await runLogin(sockets.loginSocket, provider, {
					print: (e) => {
						switch (e.type) {
							case "auth_url":
								console.log(`\nOpen this URL to sign in:\n  ${e.url}\n${e.instructions ?? ""}`);
								break;
							case "device_code":
								console.log(`\nGo to ${e.verificationUri} and enter code: ${e.userCode}\n`);
								break;
							case "message":
								console.log(e.text);
								break;
						}
					},
					ask: async (p) => {
						if (p.type === "select") {
							for (const [i, o] of p.options.entries()) console.log(`  ${i + 1}. ${o.label}`);
							const n = Number(await rl.question(`${p.message} [1-${p.options.length}]: `));
							const chosen = p.options[n - 1] ?? p.options[0];
							return chosen?.id ?? "";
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
		case undefined:
			console.log("usage: bumblebee <status|refresh-osv|login <provider>>");
			process.exitCode = 0;
			return;
		default:
			console.log("usage: bumblebee <status|refresh-osv|login <provider>>");
			process.exitCode = 1;
	}
}

main().catch((e: unknown) => {
	console.error(redactSecrets(errorMessage(e)));
	process.exit(1);
});
