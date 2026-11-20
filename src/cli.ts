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
		case "review": {
			const pr = args.find((a) => !a.startsWith("--"));
			if (!pr || !args.includes("--dry-run"))
				throw new Error(
					"usage: bumblebee review <owner/repo#n> --dry-run [--at <sha>] [--local <git dir> --title <t> --body-file <f>] [--state <file.sqlite>] [--out <file.md>] [--show-prompt] [--no-ai] [--json]",
				);
			const { dryRun } = await import("./dryrun.ts");
			const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
			const at = flag("--at");
			const local = flag("--local");
			const bodyFile = flag("--body-file");
			const body = bodyFile ? (await import("node:fs")).readFileSync(bodyFile, "utf8") : "";
			const { capture, result } = await dryRun(pr, {
				showPrompt: args.includes("--show-prompt"),
				noAi: args.includes("--no-ai"),
				...(at ? { at } : {}),
				...(local ? { local: { dir: local, title: flag("--title") ?? "Local review", body } } : {}),
				...(flag("--state") ? { state: flag("--state")! } : {}),
			});
			const outFile = flag("--out");
			if (outFile) {
				const { writeFileSync } = await import("node:fs");
				const md: string[] = [`# Bumblebee dry run: ${pr}${at ? ` at \`${at.slice(0, 10)}\`` : ""}`, ""];
				for (const c of capture) {
					if (c.event === "review") {
						const r = c.data as { comments: { path: string; line: number; body: string }[] };
						md.push(`## Inline comments (${r.comments.length})`, "");
						for (const cm of r.comments)
							md.push(`### \`${cm.path}:${cm.line}\``, "", cm.body.replace(/<!--.*?-->/g, "").trim(), "", "---", "");
					}
				}
				for (const c of capture) if (c.event === "summary") md.push("## Sticky summary comment", "", String(c.data));
				writeFileSync(outFile, md.join("\n"));
				writeFileSync(outFile.replace(/\.md$/, ".json"), JSON.stringify({ result, capture }, null, 2));
			}
			if (args.includes("--json")) {
				console.log(JSON.stringify({ result, capture }, null, 2));
				return;
			}
			for (const c of capture) {
				if (c.event === "summary") console.log(`\n━━━━ sticky summary ━━━━\n${c.data}`);
				else if (c.event === "review") {
					const r = c.data as { comments: { path: string; line: number; side: string; body: string }[] };
					console.log(`\n━━━━ review (${r.comments.length} inline comment(s)) ━━━━`);
					for (const cm of r.comments)
						console.log(`\n▸ ${cm.path}:${cm.line} (${cm.side})\n${cm.body.replace(/<!--.*?-->/g, "").trim()}`);
				} else if (c.event === "prompts") {
					for (const p of c.data as { key: string; instructions: string; input: string }[])
						console.log(
							`\n━━━━ prompt ${p.key} ━━━━\n[system]\n${p.instructions}\n\n[user]\n${p.input.slice(0, 4000)}`,
						);
				} else if (c.event.startsWith("check"))
					console.log(`\n━━━━ ${c.event} ━━━━\n${JSON.stringify(c.data, null, 2).slice(0, 2000)}`);
			}
			console.log(`\n━━━━ result ━━━━\n${JSON.stringify(result)}`);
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
