/**
 * `bumblebee login openai-codex`: signs in to the ChatGPT/Codex subscription and stores the credential in Bumblebee's
 * own credential file. The store is lock-protected and re-read per request, so a running server picks it up.
 */
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { type Config, loadLocalConfig } from "../config/env.ts";
import { createBumblebeeModels } from "../models/index.ts";

function printEvent(e: AuthEvent): void {
	switch (e.type) {
		case "auth_url":
			console.log(`\nOpen this URL to sign in:\n  ${e.url}\n${e.instructions ?? ""}`);
			return;
		case "device_code":
			console.log(`\nGo to ${e.verificationUri} and enter code: ${e.userCode}\n`);
			return;
		case "info":
		case "progress":
			console.log(e.message);
	}
}

export async function loginCodex(config: Config = loadLocalConfig()): Promise<void> {
	mkdirSync(config.paths.auth, { recursive: true, mode: 0o700 });
	const models = await createBumblebeeModels(config);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const abort = new AbortController();
	rl.once("SIGINT", () => abort.abort(new Error("login cancelled")));
	const prompt = async (p: AuthPrompt): Promise<string> => {
		// the provider cancels a pasted-code prompt once the browser callback arrives
		const signal = p.signal ? AbortSignal.any([p.signal, abort.signal]) : abort.signal;
		if (p.type !== "select") return rl.question(`${p.message} `, { signal });
		for (const [i, o] of p.options.entries()) console.log(`  ${i + 1}. ${o.label}`);
		for (;;) {
			const n = Number(await rl.question(`${p.message} [1-${p.options.length}]: `, { signal }));
			const chosen = p.options[n - 1];
			if (chosen) return chosen.id;
		}
	};
	try {
		await models.login("openai-codex", "oauth", { signal: abort.signal, notify: printEvent, prompt });
		console.log(`Signed in to openai-codex (${config.paths.credentials})`);
	} finally {
		rl.close();
	}
}
