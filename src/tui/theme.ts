/**
 * Cute Bumblebee Honey & Honeycomb TUI design system built on `@earendil-works/pi-tui`.
 * Precomputes ANSI color tokens per terminal color mode (`truecolor` / `256color`) and adapts seamlessly
 * between dark and light terminal themes (plus `BB_THEME` and `NO_COLOR`).
 */
import {
	backgroundAnsi,
	colorToOklch,
	foregroundAnsi,
	getTerminalColorMode,
	type MarkdownTheme,
	replaceControlCharacters,
	type RgbColor,
	rgbColor,
	type SelectListTheme,
	stripTerminalSequences,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TextAttributes,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { HostTuiEnv } from "../config/env.ts";
import type { Severity } from "../core/finding.ts";
import type { TriageDecision } from "../local/triage.ts";

export type ThemeScheme = "dark" | "light";
export type StyleFn = (text: string) => string;

export type BeeTheme = {
	readonly scheme: ThemeScheme;
	readonly noColor: boolean;
	readonly mode: TerminalColorMode;
	readonly honey: StyleFn;
	readonly honeyBold: StyleFn;
	readonly honeyPill: StyleFn;
	readonly text: StyleFn;
	readonly bold: StyleFn;
	readonly muted: StyleFn;
	readonly dim: StyleFn;
	readonly border: StyleFn;
	readonly borderFocus: StyleFn;
	readonly surface: StyleFn;
	readonly selectedRow: StyleFn;
	readonly success: StyleFn;
	readonly successBold: StyleFn;
	readonly warning: StyleFn;
	readonly danger: StyleFn;
	readonly dangerBold: StyleFn;
	readonly info: StyleFn;
	readonly diffAdd: StyleFn;
	readonly diffDel: StyleFn;
	readonly keycap: StyleFn;
	readonly markdown: MarkdownTheme;
	readonly selectList: SelectListTheme;
};

const identity: StyleFn = (t) => t;

function makeStyle(
	fg: ReturnType<typeof rgbColor> | undefined,
	bg: ReturnType<typeof rgbColor> | undefined,
	attrs: TextAttributes,
	mode: TerminalColorMode,
	noColor: boolean,
): StyleFn {
	if (noColor) {
		if (!attrs.bold && !attrs.dim && !attrs.italic && !attrs.underline && !attrs.inverse && !attrs.strikethrough) {
			return identity;
		}
		return (t) => styleTextWithAnsi(t, undefined, undefined, attrs);
	}
	const fgAnsi = fg ? foregroundAnsi(fg, mode) : undefined;
	const bgAnsi = bg ? backgroundAnsi(bg, mode) : undefined;
	return (t) => styleTextWithAnsi(t, fgAnsi, bgAnsi, attrs);
}

/** Infer dark vs light from terminal background RGB luminance (OKLCH L > 0.6 = light). */
export function schemeFromBackground(bg: RgbColor): ThemeScheme {
	return colorToOklch(rgbColor(bg.r, bg.g, bg.b)).l > 0.6 ? "light" : "dark";
}

/** Fast initial scheme guess before async OSC 11 reply arrives (honours `BB_THEME` and `COLORFGBG`). */
export function initialScheme(env: HostTuiEnv): ThemeScheme {
	if (env.themeOverride) return env.themeOverride;
	if (env.colorfgbg) {
		const parts = env.colorfgbg.split(";");
		const bgIdx = Number.parseInt(parts[parts.length - 1] ?? "", 10);
		if (!Number.isNaN(bgIdx) && (bgIdx === 7 || bgIdx === 15)) return "light";
	}
	return "dark";
}

export function createTheme(scheme: ThemeScheme, opts: { noColor?: boolean; mode?: TerminalColorMode } = {}): BeeTheme {
	const noColor = opts.noColor ?? false;
	const mode = opts.mode ?? getTerminalColorMode();
	const dark = scheme === "dark";

	const cHoney = dark ? rgbColor(245, 183, 49) : rgbColor(176, 102, 8);
	const cHoneyBg = dark ? rgbColor(52, 42, 20) : rgbColor(251, 240, 211);
	const cHoneyPillFg = dark ? rgbColor(26, 20, 10) : rgbColor(255, 252, 245);
	const cText = dark ? rgbColor(244, 239, 228) : rgbColor(40, 35, 29);
	const cMuted = dark ? rgbColor(152, 145, 134) : rgbColor(112, 104, 95);
	const cDim = dark ? rgbColor(105, 100, 92) : rgbColor(156, 148, 138);
	const cBorder = dark ? rgbColor(74, 70, 63) : rgbColor(210, 203, 192);
	const cBorderFocus = dark ? rgbColor(217, 155, 38) : rgbColor(176, 102, 8);
	const cSurface = dark ? rgbColor(36, 33, 28) : rgbColor(247, 243, 234);
	const cDanger = dark ? rgbColor(242, 109, 109) : rgbColor(192, 42, 42);
	const cHigh = dark ? rgbColor(245, 158, 66) : rgbColor(194, 88, 12);
	const cSuccess = dark ? rgbColor(92, 201, 139) : rgbColor(24, 134, 74);
	const cInfo = dark ? rgbColor(124, 180, 232) : rgbColor(35, 102, 168);

	const honey = makeStyle(cHoney, undefined, {}, mode, noColor);
	const honeyBold = makeStyle(cHoney, undefined, { bold: true }, mode, noColor);
	const honeyPill = makeStyle(cHoneyPillFg, cHoney, { bold: true }, mode, noColor);
	const text = makeStyle(cText, undefined, {}, mode, noColor);
	const bold = makeStyle(cText, undefined, { bold: true }, mode, noColor);
	const muted = makeStyle(cMuted, undefined, {}, mode, noColor);
	const dim = makeStyle(cDim, undefined, { dim: true }, mode, noColor);
	const border = makeStyle(cBorder, undefined, {}, mode, noColor);
	const borderFocus = makeStyle(cBorderFocus, undefined, {}, mode, noColor);
	const surface = makeStyle(cText, cSurface, {}, mode, noColor);
	const selectedRow = makeStyle(cText, cHoneyBg, { bold: true }, mode, noColor);
	const success = makeStyle(cSuccess, undefined, {}, mode, noColor);
	const successBold = makeStyle(cSuccess, undefined, { bold: true }, mode, noColor);
	const warning = makeStyle(cHigh, undefined, { bold: true }, mode, noColor);
	const danger = makeStyle(cDanger, undefined, {}, mode, noColor);
	const dangerBold = makeStyle(cDanger, undefined, { bold: true }, mode, noColor);
	const info = makeStyle(cInfo, undefined, {}, mode, noColor);
	const diffAdd = makeStyle(cSuccess, undefined, {}, mode, noColor);
	const diffDel = makeStyle(cDanger, undefined, {}, mode, noColor);
	const keycap = makeStyle(cHoney, cSurface, { bold: true }, mode, noColor);

	const markdown: MarkdownTheme = {
		heading: honeyBold,
		link: info,
		linkUrl: muted,
		code: honey,
		codeBlock: text,
		codeBlockBorder: border,
		quote: muted,
		quoteBorder: borderFocus,
		hr: border,
		listBullet: honey,
		bold,
		italic: makeStyle(cText, undefined, { italic: true }, mode, noColor),
		strikethrough: makeStyle(cMuted, undefined, { strikethrough: true }, mode, noColor),
		underline: makeStyle(cText, undefined, { underline: true }, mode, noColor),
	};

	const selectList: SelectListTheme = {
		selectedPrefix: honeyBold,
		selectedText: selectedRow,
		description: muted,
		scrollInfo: dim,
		noMatch: muted,
	};

	return {
		scheme,
		noColor,
		mode,
		honey,
		honeyBold,
		honeyPill,
		text,
		bold,
		muted,
		dim,
		border,
		borderFocus,
		surface,
		selectedRow,
		success,
		successBold,
		warning,
		danger,
		dangerBold,
		info,
		diffAdd,
		diffDel,
		keycap,
		markdown,
		selectList,
	};
}

/** Honeycomb confidence meter (`⬢⬢⬢⬢⬡ 4/5`) colored by band. */
export function confidenceMeter(band: number, theme: BeeTheme): string {
	const clamped = Math.max(1, Math.min(5, Math.round(band)));
	const filled = "⬢".repeat(clamped);
	const empty = "⬡".repeat(5 - clamped);
	const tone =
		clamped >= 5
			? theme.successBold
			: clamped === 4
				? theme.success
				: clamped === 3
					? theme.honeyBold
					: theme.dangerBold;
	return `${tone(filled)}${theme.dim(empty)} ${tone(`${clamped}/5`)}`;
}

/** Color-independent severity badge (distinct shape + text label so 256-color / NO_COLOR stay unambiguous). */
export function severityBadge(severity: Severity, blocking: boolean, theme: BeeTheme): string {
	if (blocking) return theme.dangerBold("✖ BLOCK");
	switch (severity) {
		case "critical":
			return theme.dangerBold("▲ CRIT ");
		case "high":
			return theme.warning("◆ HIGH ");
		case "medium":
			return theme.honeyBold("● MED  ");
		case "low":
			return theme.info("○ LOW  ");
		case "info":
			return theme.muted("· INFO ");
	}
}

/** Compact triage status pill (`✓ keep`, `× drop`, `· todo`). */
export function decisionBadge(decision: TriageDecision | undefined, theme: BeeTheme): string {
	if (decision === "keep") return theme.successBold("✓ keep");
	if (decision === "drop") return theme.muted("× drop");
	return theme.dim("· todo");
}

const SPINNER_FRAMES = ["⬢ ⬡ ⬡", "⬡ ⬢ ⬡", "⬡ ⬡ ⬢", "⬡ ⬢ ⬡"] as const;

export function honeycombSpinner(tick: number, theme: BeeTheme): string {
	return theme.honeyBold(SPINNER_FRAMES[tick % SPINNER_FRAMES.length] ?? "⬢ ⬡ ⬡");
}

/** Smooth honey progress bar (`━━━━━────`). */
export function progressBar(ratio: number, width: number, theme: BeeTheme): string {
	const w = Math.max(4, width);
	const clamped = Math.max(0, Math.min(1, ratio));
	const filled = Math.round(clamped * w);
	return theme.honey("━".repeat(filled)) + theme.dim("─".repeat(w - filled));
}

/** Pad or truncate an ANSI string to an exact visible column width. */
export function fitLine(line: string, width: number): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(line, width);
	const vis = visibleWidth(clipped);
	return vis < width ? `${clipped}${" ".repeat(width - vis)}` : clipped;
}

/** Join left and right aligned strings onto one line of exact `width`. */
export function splitRow(left: string, right: string, width: number): string {
	if (width <= 0) return "";
	const rw = visibleWidth(right);
	if (rw >= width) return fitLine(right, width);
	const maxLeft = Math.max(0, width - rw - 1);
	const clippedLeft = truncateToWidth(left, maxLeft);
	const gap = Math.max(1, width - visibleWidth(clippedLeft) - rw);
	return `${clippedLeft}${" ".repeat(gap)}${right}`;
}

/** Rounded box-drawing card (`╭─╮` / `╰─╯`) for primary panes only. */
export function renderCard(opts: {
	title?: string;
	rightTitle?: string;
	lines: readonly string[];
	width: number;
	focused?: boolean;
	theme: BeeTheme;
}): string[] {
	const { width, theme } = opts;
	if (width < 6) return opts.lines.map((l) => fitLine(l, width));
	const b = opts.focused ? theme.borderFocus : theme.border;
	const innerW = width - 4;
	const out: string[] = [];

	// Top border with optional title & rightTitle
	const titlePart = opts.title ? ` ${opts.title} ` : "";
	const rightPart = opts.rightTitle ? ` ${opts.rightTitle} ` : "";
	const topInner = width - 2;
	const titleW = visibleWidth(titlePart);
	const rightW = visibleWidth(rightPart);
	if (titlePart && rightPart && titleW + rightW + 2 <= topInner) {
		const fill = Math.max(1, topInner - titleW - rightW - 1);
		out.push(`${b("╭─")}${titlePart}${b("─".repeat(fill))}${rightPart}${b("╮")}`);
	} else if (titlePart && titleW + 2 <= topInner) {
		const fill = Math.max(0, topInner - titleW - 1);
		out.push(`${b("╭─")}${titlePart}${b("─".repeat(fill))}${b("╮")}`);
	} else {
		out.push(b(`╭${"─".repeat(topInner)}╮`));
	}

	for (const raw of opts.lines) {
		const content = fitLine(raw, innerW);
		out.push(`${b("│")} ${content} ${b("│")}`);
	}

	out.push(b(`╰${"─".repeat(topInner)}╯`));
	return out;
}

/** Accent left-gutter section (`▎`) used inside detail panes (avoids nested box-in-box clutter). */
export function accentSection(
	title: string,
	lines: readonly string[],
	width: number,
	accent: StyleFn,
	theme: BeeTheme,
): string[] {
	const inner = Math.max(1, width - 2);
	const bar = accent("▎");
	const out: string[] = [fitLine(`${bar} ${accent(title)}`, width)];
	for (const l of lines) {
		out.push(fitLine(`${bar} ${truncateToWidth(l, inner)}`, width));
	}
	return out.length > 1 ? out : [fitLine(`${bar} ${theme.muted(title)}`, width)];
}

/** Persistent bottom keybinding bar; collapses gracefully to `? help` on narrow viewports. */
export function renderKeyBar(hints: readonly { key: string; label: string }[], width: number, theme: BeeTheme): string {
	if (width < 20) return fitLine(`${theme.keycap(" ? ")} ${theme.muted("help")}`, width);
	const parts: string[] = [];
	let used = 0;
	for (const h of hints) {
		const chunk = `${theme.keycap(` ${h.key} `)} ${theme.muted(h.label)}`;
		const w = visibleWidth(chunk) + (parts.length > 0 ? 2 : 0);
		if (used + w > width) break;
		parts.push(chunk);
		used += w;
	}
	if (parts.length === 0) return fitLine(`${theme.keycap(" ? ")} ${theme.muted("help")}`, width);
	return fitLine(parts.join("  "), width);
}

/** Strip ANSI/OSC/CSI escapes and C0/C1 control characters (incl. CR/LF) from untrusted single-line text. */
export function safeInline(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text).replace(/[\r\n]+/g, " "));
}

/** Strip ANSI/OSC/CSI escapes and control characters per line from untrusted multiline text. */
export function safeMultiline(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((l) => replaceControlCharacters(l))
		.join("\n");
}

/** Human-readable relative time ("just now", "4m ago", "2h ago", "3d ago"). */
export function relativeTime(ts: number, now = Date.now()): string {
	const sec = Math.max(0, Math.floor((now - ts) / 1000));
	if (sec < 45) return "just now";
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m ago`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h ago`;
	const day = Math.floor(hr / 24);
	return `${day}d ago`;
}
