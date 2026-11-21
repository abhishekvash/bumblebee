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
import { redactSecrets } from "./review/redact.ts";

const [command, ...args] = process.argv.slice(2);
/**
 * Socket paths only need BB_DATA_DIR (same layout as config/env.ts `paths.adminSocket`): status and login must not
 * read the server's secret files or validate unrelated settings.
 */
const runDir = () => `${process.env.BB_DATA_DIR || "/data"}/run`;
const adminSocket = () => `${runDir()}/admin.sock`;
const loginSocket = () => `${runDir()}/login.sock`;

const REVIEW_USAGE =
	"usage: bumblebee review <owner/repo#n> --dry-run [--at <sha>] [--local <git dir> --title <t> --body-file <f>] [--state <file.sqlite>] [--out <file.md>] [--show-prompt] [--no-ai] [--json]";
const VALUE_FLAGS = new Set(["--at", "--local", "--title", "--body-file", "--state", "--out"]);
const BOOL_FLAGS = new Set(["--dry-run", "--show-prompt", "--no-ai", "--json"]);

/** Options and positionals parsed together: a flag's value is never taken for the PR, and a missing value is an error. */
function parseReviewArgs(argv: readonly string[]): { pr: string; values: Map<string, string>; bools: Set<string> } {
	const values = new Map<string, string>();
	const bools = new Set<string>();
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (VALUE_FLAGS.has(a)) {
			const v = argv[i + 1];
			if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value\n${REVIEW_USAGE}`);
			values.set(a, v);
			i++;
		} else if (BOOL_FLAGS.has(a)) bools.add(a);
		else if (a.startsWith("--")) throw new Error(`unknown option ${a}\n${REVIEW_USAGE}`);
		else positional.push(a);
	}
	if (positional.length !== 1 || !bools.has("--dry-run")) throw new Error(REVIEW_USAGE);
	return { pr: positional[0]!, values, bools };
}

async function main(): Promise<void> {
	switch (command) {
		case "status": {
			console.log(JSON.stringify(await callAdmin(adminSocket(), "status"), null, 2));
			return;
		}
		case "refresh-osv": {
			const r = (await callAdmin(adminSocket(), "refresh-osv", undefined, 1_900_000)) as {
				ok?: boolean;
				detail?: string;
			};
			console.log(r?.detail ?? JSON.stringify(r));
			process.exitCode = r?.ok ? 0 : 1;
			return;
		}
		case "login": {
			const provider = args[0];
			if (!provider) throw new Error("usage: bumblebee login <provider>   (e.g. openai-codex)");
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				await runLogin(loginSocket(), provider, {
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
			const { pr, values, bools } = parseReviewArgs(args);
			const flag = (k: string) => values.get(k);
			const at = flag("--at");
			const outFile = flag("--out");
			if (outFile && !/\.md$/i.test(outFile))
				throw new Error(`--out must name a .md file (the JSON goes next to it): ${outFile}`);
			if (at && flag("--local")) throw new Error("--at is not supported with --local");
			// --json: stdout carries only the JSON document. The logger (loaded with dryrun.ts) writes to stdout, so it is
			// silenced here; errors still reach stderr below.
			if (bools.has("--json")) process.env.BB_LOG_LEVEL = "silent";
			const { dryRun } = await import("./dryrun.ts");
			const local = flag("--local");
			const bodyFile = flag("--body-file");
			const body = bodyFile ? (await import("node:fs")).readFileSync(bodyFile, "utf8") : "";
			const { capture, result } = await dryRun(pr, {
				showPrompt: bools.has("--show-prompt"),
				noAi: bools.has("--no-ai"),
				...(at ? { at } : {}),
				...(local ? { local: { dir: local, title: flag("--title") ?? "Local review", body } } : {}),
				...(flag("--state") ? { state: flag("--state")! } : {}),
			});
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
				writeFileSync(outFile.replace(/\.md$/i, ".json"), JSON.stringify({ result, capture }, null, 2));
			}
			// a review that didn't complete is a failed command (scripts and CI see it)
			const outcome = result as { status?: string } | undefined;
			if (outcome?.status !== "completed") process.exitCode = 1;
			if (bools.has("--json")) {
				console.log(JSON.stringify({ result, capture }, null, 2));
				return;
			}
			// PR and model text reach the terminal: strip control characters so escape sequences can't take effect
			// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
			const out = (t: string) => console.log(t.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
			for (const c of capture) {
				if (c.event === "summary") out(`\n━━━━ sticky summary ━━━━\n${c.data}`);
				else if (c.event === "review") {
					const r = c.data as { comments: { path: string; line: number; side: string; body: string }[] };
					out(`\n━━━━ review (${r.comments.length} inline comment(s)) ━━━━`);
					for (const cm of r.comments)
						out(`\n▸ ${cm.path}:${cm.line} (${cm.side})\n${cm.body.replace(/<!--.*?-->/g, "").trim()}`);
				} else if (c.event === "prompts") {
					for (const p of c.data as { key: string; instructions: string; input: string }[])
						out(`\n━━━━ prompt ${p.key} ━━━━\n[system]\n${p.instructions}\n\n[user]\n${p.input.slice(0, 4000)}`);
				} else if (c.event.startsWith("check"))
					out(`\n━━━━ ${c.event} ━━━━\n${JSON.stringify(c.data, null, 2).slice(0, 2000)}`);
			}
			out(`\n━━━━ result ━━━━\n${JSON.stringify(result)}`);
			return;
		}
		default:
			console.log("usage: bumblebee <status|login <provider>|review <owner/repo#n> --dry-run>");
			process.exitCode = command ? 1 : 0;
	}
}

main().catch((e: unknown) => {
	console.error(redactSecrets(e instanceof Error ? e.message : String(e)));
	process.exit(1);
});
