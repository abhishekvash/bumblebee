#!/usr/bin/env node
/**
 * Installs `~/.local/bin/bumblebee`: a launcher that runs this checkout with the Node that installed it. Reviews start
 * inside other repositories, and one that pins an older Node (.nvmrc, mise) would otherwise break the command there.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "bin", "bumblebee.mjs");
const binDir = join(homedir(), ".local", "bin");
const target = join(binDir, "bumblebee");
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

mkdirSync(binDir, { recursive: true });
// remove first: an older install is a symlink into the checkout, and writing would go through it
rmSync(target, { force: true });
writeFileSync(
	target,
	`#!/bin/sh
# Written by Bumblebee's scripts/install-bin.mjs
node=${quote(process.execPath)}
[ -x "$node" ] || node=node
exec "$node" ${quote(entry)} "$@"
`,
);
chmodSync(target, 0o755);

console.log(`Installed ${target} (runs ${entry})`);
if (!(process.env.PATH ?? "").split(":").includes(binDir)) {
	console.log(`\n${binDir} is not on your PATH. Add this line to your shell profile (~/.zshrc on macOS):`);
	console.log('  export PATH="$HOME/.local/bin:$PATH"\n');
}
if (!existsSync(join(root, "vendor", "pi-claude-code", "dist", "provider.js"))) {
	console.log("Note: vendor/pi-claude-code/dist is missing. Run `pnpm build:vendor` before running AI reviews.");
}
