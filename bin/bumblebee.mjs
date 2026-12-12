#!/usr/bin/env node
const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (Number.isNaN(major) || major < 24) {
	console.error(
		`Bumblebee requires Node.js >= 24 (found v${process.versions.node}). Switch Node versions (e.g. via mise/nvm) or run with a Node 24+ binary.`,
	);
	process.exit(2);
}

await import("../src/cli.ts");
