/**
 * Entry point for the Bumblebee interactive TUI (`bumblebee` in a TTY or `bumblebee tui`).
 * Dynamically imported by `src/cli.ts` so non-TUI commands pay zero startup cost.
 */
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { createBumblebeeApp } from "./app.ts";

export async function runTui(opts: { repo?: string } = {}): Promise<void> {
	const terminal = new ProcessTerminal();
	const app = createBumblebeeApp(terminal, opts.repo ? { repo: opts.repo } : {});
	await app.start(opts.repo ?? ".");
}
