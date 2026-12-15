/**
 * Domain-free modal dialog primitives built on `TuiAltScreen.showOverlay()`.
 * Handles Kitty `isKeyRelease` filtering, `Input` focus synchronization, and secondary action keys safely
 * (e.g. `Alt+c` intercepted before `Input.handleInput` so `Input`'s built-in `Ctrl+y` yank never collides).
 */
import {
	type Component,
	type Focusable,
	fuzzyFilter,
	Input,
	isKeyRelease,
	type KeyId,
	matchesKey,
	type OverlayHandle,
	type SelectItem,
	SelectList,
	type TuiAltScreen,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type BeeTheme, fitLine, renderCard, renderKeyBar } from "./theme.ts";

export type OverlayController = {
	close(): void;
};

/** Single-line text prompt overlay with optional secondary shortcut (e.g., `Alt+c` to copy Markdown). */
export function showTextPromptOverlay(
	tui: TuiAltScreen,
	getTheme: () => BeeTheme,
	opts: {
		title: string;
		subtitle?: string;
		initialValue?: string;
		placeholder?: string;
		submitLabel?: string;
		secondaryKey?: { key: string; match: KeyId; label: string; onTrigger: (value: string) => void };
		onSubmit: (value: string) => void;
		onCancel?: () => void;
	},
): OverlayController {
	const input = new Input({
		prompt: "▸ ",
		...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
	});
	if (opts.initialValue) input.setValue(opts.initialValue);

	let handle: OverlayHandle | undefined;
	const close = () => {
		if (!handle) return;
		handle.hide();
		handle = undefined;
		tui.requestRender();
	};

	const comp: Component & Focusable = {
		focused: false,
		handleInput(data: string) {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "escape")) {
				close();
				opts.onCancel?.();
				return;
			}
			if (opts.secondaryKey && matchesKey(data, opts.secondaryKey.match)) {
				const v = input.getValue();
				close();
				opts.secondaryKey.onTrigger(v);
				return;
			}
			if (matchesKey(data, "enter")) {
				const v = input.getValue();
				close();
				opts.onSubmit(v);
				return;
			}
			input.focused = comp.focused;
			input.handleInput(data);
			tui.requestRender();
		},
		render(width: number): string[] {
			const theme = getTheme();
			const innerW = Math.max(12, width - 4);
			input.focused = comp.focused;
			const lines: string[] = [];
			if (opts.subtitle) {
				for (const l of wrapTextWithAnsi(theme.muted(opts.subtitle), innerW)) lines.push(l);
				lines.push("");
			}
			lines.push(...input.render(innerW));
			lines.push("");
			const hints = [
				{ key: "Enter", label: opts.submitLabel ?? "confirm" },
				...(opts.secondaryKey ? [{ key: opts.secondaryKey.key, label: opts.secondaryKey.label }] : []),
				{ key: "Esc", label: "cancel" },
			];
			lines.push(renderKeyBar(hints, innerW, theme));
			return renderCard({
				title: theme.honeyBold(opts.title),
				lines,
				width,
				focused: true,
				theme,
			});
		},
		invalidate() {
			input.invalidate();
		},
	};

	handle = tui.showOverlay(comp, {
		anchor: "center",
		width: "72%",
		minWidth: 44,
		maxHeight: 14,
	});
	tui.setFocus(comp);
	tui.requestRender();
	return { close };
}

/** Fuzzy-searchable picker overlay (`Input` + `SelectList` + `fuzzyFilter`), with optional free-text acceptance. */
export function showFuzzyPickerOverlay(
	tui: TuiAltScreen,
	getTheme: () => BeeTheme,
	opts: {
		title: string;
		subtitle?: string;
		items: readonly SelectItem[];
		placeholder?: string;
		allowCustom?: boolean;
		/** Item highlighted when the picker opens (e.g. the current choice). */
		selectedValue?: string;
		onSelect: (value: string) => void;
		onCancel?: () => void;
	},
): OverlayController {
	const input = new Input({ prompt: "/ ", placeholder: opts.placeholder ?? "Type to filter…" });
	let currentItems: SelectItem[] = [...opts.items];
	let list = new SelectList(currentItems, 10, getTheme().selectList);
	const initialIdx =
		opts.selectedValue === undefined ? -1 : currentItems.findIndex((it) => it.value === opts.selectedValue);
	if (initialIdx > 0) list.setSelectedIndex(initialIdx);

	const rebuildList = (query: string) => {
		const q = query.trim();
		const filtered = q
			? fuzzyFilter([...opts.items], q, (it) => `${it.label} ${it.description ?? ""}`)
			: [...opts.items];
		if (opts.allowCustom && q && !filtered.some((it) => it.value === q)) {
			currentItems = [...filtered, { value: q, label: q, description: "custom" }];
		} else {
			currentItems = filtered;
		}
		list = new SelectList(currentItems, 10, getTheme().selectList);
	};

	let handle: OverlayHandle | undefined;
	const close = () => {
		if (!handle) return;
		handle.hide();
		handle = undefined;
		tui.requestRender();
	};

	const comp: Component & Focusable = {
		focused: false,
		handleInput(data: string) {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "escape")) {
				close();
				opts.onCancel?.();
				return;
			}
			if (matchesKey(data, "up") || matchesKey(data, "ctrl+p")) {
				list.handleInput("\x1b[A");
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "down") || matchesKey(data, "ctrl+n")) {
				list.handleInput("\x1b[B");
				tui.requestRender();
				return;
			}
			if (matchesKey(data, "enter")) {
				const selected = list.getSelectedItem();
				const typed = input.getValue().trim();
				const chosen = selected ? selected.value : opts.allowCustom && typed ? typed : undefined;
				if (chosen !== undefined) {
					close();
					opts.onSelect(chosen);
				}
				return;
			}
			const before = input.getValue();
			input.focused = comp.focused;
			input.handleInput(data);
			const after = input.getValue();
			if (after !== before) rebuildList(after);
			tui.requestRender();
		},
		render(width: number): string[] {
			const theme = getTheme();
			const innerW = Math.max(16, width - 4);
			input.focused = comp.focused;
			const lines: string[] = [];
			if (opts.subtitle) {
				lines.push(fitLine(theme.muted(opts.subtitle), innerW));
			}
			lines.push(...input.render(innerW));
			lines.push(theme.border("─".repeat(innerW)));
			if (currentItems.length === 0) {
				lines.push(
					fitLine(
						theme.muted(
							opts.allowCustom && input.getValue().trim()
								? `Press Enter to use "${input.getValue().trim()}"`
								: "No matches.",
						),
						innerW,
					),
				);
			} else {
				lines.push(...list.render(innerW));
			}
			lines.push("");
			lines.push(
				renderKeyBar(
					[
						{ key: "↑/↓", label: "move" },
						{ key: "Enter", label: "select" },
						{ key: "Esc", label: "cancel" },
					],
					innerW,
					theme,
				),
			);
			return renderCard({
				title: theme.honeyBold(opts.title),
				lines,
				width,
				focused: true,
				theme,
			});
		},
		invalidate() {
			input.invalidate();
			list.invalidate();
		},
	};

	handle = tui.showOverlay(comp, {
		anchor: "center",
		width: "70%",
		minWidth: 44,
		maxHeight: 20,
	});
	tui.setFocus(comp);
	tui.requestRender();
	return { close };
}

/** Simple yes/no confirmation modal. */
export function showConfirmOverlay(
	tui: TuiAltScreen,
	getTheme: () => BeeTheme,
	opts: {
		title: string;
		message: string;
		confirmLabel?: string;
		onConfirm: () => void;
		onCancel?: () => void;
	},
): OverlayController {
	let handle: OverlayHandle | undefined;
	const close = () => {
		if (!handle) return;
		handle.hide();
		handle = undefined;
		tui.requestRender();
	};

	const comp: Component & Focusable = {
		focused: false,
		handleInput(data: string) {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "y") || matchesKey(data, "enter")) {
				close();
				opts.onConfirm();
				return;
			}
			if (matchesKey(data, "n") || matchesKey(data, "escape")) {
				close();
				opts.onCancel?.();
			}
		},
		render(width: number): string[] {
			const theme = getTheme();
			const innerW = Math.max(16, width - 4);
			const lines = [
				...wrapTextWithAnsi(theme.text(opts.message), innerW),
				"",
				renderKeyBar(
					[
						{ key: "y / Enter", label: opts.confirmLabel ?? "confirm" },
						{ key: "n / Esc", label: "cancel" },
					],
					innerW,
					theme,
				),
			];
			return renderCard({
				title: theme.warning(opts.title),
				lines,
				width,
				focused: true,
				theme,
			});
		},
		invalidate() {},
	};

	handle = tui.showOverlay(comp, {
		anchor: "center",
		width: "60%",
		minWidth: 40,
		maxHeight: 12,
	});
	tui.setFocus(comp);
	tui.requestRender();
	return { close };
}

/** Read-only informational / help / setup modal with optional custom action keys. */
export function showInfoOverlay(
	tui: TuiAltScreen,
	getTheme: () => BeeTheme,
	opts: {
		title: string;
		renderBody: (innerWidth: number, theme: BeeTheme) => string[];
		actions?: readonly { key: string; match: KeyId; label: string; onTrigger: () => void }[];
		onClose?: () => void;
	},
): OverlayController {
	let handle: OverlayHandle | undefined;
	const close = () => {
		if (!handle) return;
		handle.hide();
		handle = undefined;
		opts.onClose?.();
		tui.requestRender();
	};

	const comp: Component & Focusable = {
		focused: false,
		handleInput(data: string) {
			if (isKeyRelease(data)) return;
			if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "?")) {
				close();
				return;
			}
			for (const a of opts.actions ?? []) {
				if (matchesKey(data, a.match)) {
					a.onTrigger();
					tui.requestRender();
					return;
				}
			}
		},
		render(width: number): string[] {
			const theme = getTheme();
			const innerW = Math.max(20, width - 4);
			const body = opts.renderBody(innerW, theme);
			const hints = [
				...(opts.actions ?? []).map((a) => ({ key: a.key, label: a.label })),
				{ key: "Esc", label: "close" },
			];
			return renderCard({
				title: theme.honeyBold(opts.title),
				lines: [...body, "", renderKeyBar(hints, innerW, theme)],
				width,
				focused: true,
				theme,
			});
		},
		invalidate() {},
	};

	handle = tui.showOverlay(comp, {
		anchor: "center",
		width: "76%",
		minWidth: 48,
		maxHeight: "82%",
	});
	tui.setFocus(comp);
	tui.requestRender();
	return { close };
}
