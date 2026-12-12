/**
 * Portable clipboard copy (SSH OSC 52, pi-tui native clipboard, pbcopy/wl-copy/xclip) and safe async `$EDITOR`
 * launching with clean `TuiAltScreen` suspend/resume (`preserveScreen: true`).
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, relative } from "node:path";
import { getNativeClipboard, type Terminal, type TuiAltScreen } from "@earendil-works/pi-tui";
import type { HostTuiEnv } from "../config/env.ts";
import { contain } from "../core/files.ts";

function writeOsc52(terminal: Terminal | undefined, text: string): boolean {
	const b64 = Buffer.from(text, "utf8").toString("base64");
	const seq = `\x1b]52;c;${b64}\x07`;
	if (terminal) {
		terminal.write(seq);
		return true;
	}
	if (process.stdout.isTTY) {
		process.stdout.write(seq);
		return true;
	}
	return false;
}

function runClipboardCmd(bin: string, args: readonly string[], text: string): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const child = spawn(bin, args, { stdio: ["pipe", "ignore", "ignore"] });
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
		child.stdin.on("error", () => undefined);
		child.stdin.end(text);
	});
}

/** Copy text to the user's clipboard; returns true on best-effort success. */
export async function copyToClipboard(text: string, env: HostTuiEnv, terminal?: Terminal): Promise<boolean> {
	// Over SSH, OSC 52 copies to the user's local terminal instead of the remote host's clipboard
	if (env.ssh) {
		return writeOsc52(terminal, text);
	}
	try {
		const native = getNativeClipboard();
		if (native?.setText) {
			await native.setText(text);
			return true;
		}
	} catch {
		/* fall through to CLI helpers */
	}
	if (process.platform === "darwin") {
		if (await runClipboardCmd("pbcopy", [], text)) return true;
	} else if (process.platform === "linux") {
		if (env.wayland && (await runClipboardCmd("wl-copy", [], text))) return true;
		if (env.x11 && (await runClipboardCmd("xclip", ["-selection", "clipboard"], text))) return true;
		if (env.x11 && (await runClipboardCmd("xsel", ["--clipboard", "--input"], text))) return true;
	}
	return writeOsc52(terminal, text);
}

/** Minimal shell-like argv tokenizer for `$VISUAL` / `$EDITOR` (supports quotes & POSIX backslash escapes, no shell). */
export function splitEditorCommand(raw: string): string[] {
	const tokens: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i] ?? "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			else cur += ch;
		} else if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
				cur += raw[i + 1];
				i++;
			} else {
				cur += ch;
			}
		} else if (ch === "\\" && i + 1 < raw.length) {
			cur += raw[i + 1];
			i++;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (cur) {
				tokens.push(cur);
				cur = "";
			}
		} else {
			cur += ch;
		}
	}
	if (cur) tokens.push(cur);
	return tokens;
}

const GUI_GOTO_EDITORS = new Set(["code", "code-insiders", "cursor", "windsurf", "codium", "zed", "subl"]);
const VIM_LINE_EDITORS = new Set(["vim", "nvim", "vi"]);
const PLUS_LINE_EDITORS = new Set(["nano", "emacs", "micro", "kak"]);

function isNonWaitingGui(binName: string, extraArgs: readonly string[]): boolean {
	if (!GUI_GOTO_EDITORS.has(binName)) return false;
	return !extraArgs.some((a) => a === "-w" || a === "--wait");
}

function editorArgsFor(binName: string, safeTarget: string, line: number): string[] {
	if (
		binName === "code" ||
		binName === "code-insiders" ||
		binName === "cursor" ||
		binName === "windsurf" ||
		binName === "codium"
	) {
		return ["--goto", `${safeTarget}:${line}`];
	}
	if (binName === "zed" || binName === "subl") {
		return [`${safeTarget}:${line}`];
	}
	if (binName === "hx" || binName === "helix") {
		return [`${safeTarget}:${line}`];
	}
	if (VIM_LINE_EDITORS.has(binName)) {
		return [`+${line}`, "--", safeTarget];
	}
	if (PLUS_LINE_EDITORS.has(binName)) {
		return [`+${line}`, safeTarget];
	}
	return [safeTarget];
}

export type EditorLaunchResult = { ok: true; message: string } | { ok: false; message: string };

/**
 * Safely open `relPath:line` inside `repoTop` using `$VISUAL` / `$EDITOR`.
 * - Verifies symlink-safe containment inside `repoTop`.
 * - Never invokes a shell (`shell: false`), prevents leading-dash option injection.
 * - Spawns non-waiting GUI editors asynchronously without disturbing `TuiAltScreen`.
 * - Suspends `TuiAltScreen` cleanly (`drainInput` + `stop({ preserveScreen: true })`) for terminal editors.
 */
export async function openInEditor(opts: {
	tui: TuiAltScreen;
	terminal: Terminal;
	repoTop: string;
	relPath: string;
	line: number;
	env: HostTuiEnv;
	shouldResume?: () => boolean;
	/** Called right before handing the foreground TTY to a terminal editor (e.g. swap SIGINT to no-op). */
	onSuspend?: () => void;
	/** Called right after the foreground terminal editor exits, before resuming TUI. */
	onResume?: () => void;
}): Promise<EditorLaunchResult> {
	const rawCmd = opts.env.visual ?? opts.env.editor;
	if (!rawCmd) {
		return { ok: false, message: "Set $VISUAL or $EDITOR to open files directly." };
	}
	const parts = splitEditorCommand(rawCmd);
	const bin = parts[0];
	if (!bin) return { ok: false, message: "Invalid $EDITOR value." };
	const extraArgs = parts.slice(1);

	let realRoot: string;
	let absPath: string;
	try {
		realRoot = realpathSync(opts.repoTop);
		absPath = contain(realRoot, opts.relPath);
	} catch {
		return { ok: false, message: `Refused to open path outside repo: ${opts.relPath}` };
	}
	if (!existsSync(absPath)) {
		return { ok: false, message: `File not found on disk (deleted?): ${opts.relPath}` };
	}

	const binName = basename(bin).toLowerCase();
	const normalizedRel = relative(realRoot, absPath);
	const safeRel = normalizedRel.startsWith("-") || normalizedRel.startsWith("+") ? `./${normalizedRel}` : normalizedRel;
	const targetArgs = editorArgsFor(binName, safeRel, Math.max(1, opts.line));
	const fullArgs = [...extraArgs, ...targetArgs];

	if (isNonWaitingGui(binName, extraArgs)) {
		return new Promise<EditorLaunchResult>((resolve) => {
			const child = spawn(bin, fullArgs, { cwd: realRoot, stdio: "ignore", detached: true });
			child.once("error", (e) => resolve({ ok: false, message: `Could not launch ${bin}: ${e.message}` }));
			child.once("spawn", () => {
				child.unref();
				resolve({ ok: true, message: `Opened ${normalizedRel}:${opts.line} in ${binName}` });
			});
		});
	}

	await opts.terminal.drainInput(200, 40).catch(() => undefined);
	opts.onSuspend?.();
	opts.tui.stop({ preserveScreen: true });
	try {
		const code = await new Promise<number | null>((resolve, reject) => {
			const child = spawn(bin, fullArgs, { cwd: realRoot, stdio: "inherit" });
			child.on("error", reject);
			child.on("close", (c) => resolve(c));
		});
		return code === 0
			? { ok: true, message: `Returned from ${binName}` }
			: { ok: false, message: `${binName} exited with status ${String(code ?? "?")}` };
	} catch (e: unknown) {
		const msg = e instanceof Error ? e.message : String(e);
		return { ok: false, message: `Could not launch ${bin}: ${msg}` };
	} finally {
		opts.onResume?.();
		if (opts.shouldResume?.() ?? true) {
			opts.tui.start();
			opts.tui.requestRender(true);
		}
	}
}
