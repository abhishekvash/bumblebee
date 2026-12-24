/** Terminal questions and output lines for `bumblebee setup`. */
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export const ok = (s: string) => console.log(`  ✓ ${s}`);
export const bad = (s: string) => console.log(`  ✗ ${s}`);
export const info = (s: string) => console.log(`    ${s}`);
export const heading = (s: string) => console.log(`\n${s}`);

export async function question(text: string, o: { hidden?: boolean } = {}): Promise<string> {
	const muted = new Writable({ write: (_chunk, _enc, done) => done() });
	const rl = createInterface({ input: process.stdin, output: o.hidden ? muted : process.stdout, terminal: true });
	// after createInterface, which turns the terminal's echo off: a fast paste must not show
	if (o.hidden) process.stdout.write(text);
	const abort = new AbortController();
	rl.once("SIGINT", () => abort.abort(new Error("setup cancelled")));
	try {
		return (await rl.question(o.hidden ? "" : text, { signal: abort.signal })).trim();
	} catch (e: unknown) {
		throw abort.signal.aborted ? new Error("setup cancelled (run it again any time)") : e;
	} finally {
		rl.close();
		if (o.hidden) process.stdout.write("\n");
	}
}

export async function confirm(text: string, def: boolean): Promise<boolean> {
	const answer = (await question(`  ${text} ${def ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
	return answer ? answer.startsWith("y") : def;
}
