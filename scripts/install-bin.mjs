#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = join(root, "bin", "bumblebee.mjs");
const binDir = join(homedir(), ".local", "bin");
const target = join(binDir, "bumblebee");

chmodSync(launcher, 0o755);
mkdirSync(binDir, { recursive: true });
try {
	unlinkSync(target);
} catch (err) {
	if (err?.code !== "ENOENT") throw err;
}
symlinkSync(launcher, target);

console.log(`Linked ${target} -> ${launcher}`);
const pathEntries = (process.env.PATH ?? "").split(":");
if (!pathEntries.includes(binDir)) {
	console.log(`Note: ${binDir} is not currently on PATH. Add it to your shell profile to run \`bumblebee\` anywhere.`);
}
if (!existsSync(join(root, "vendor", "pi-claude-code", "dist", "provider.js"))) {
	console.log("Note: vendor/pi-claude-code/dist is missing — run `pnpm build:vendor` before running AI reviews.");
}
