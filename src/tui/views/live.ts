/**
 * Screen 2 — Live Pipeline Monitor.
 * Displays the animated 3-step review funnel (`Find -> Verify -> Merge`), deterministic scanner status
 * (even during `--no-ai` runs when `withProgress` is bypassed), live currently-read path, rate-limit countdowns,
 * and a collapsible warnings/log drawer fed by `app.ts`'s app-lifetime log router.
 */
import { type Component, isKeyRelease, matchesKey, ScrollView, VStack } from "@earendil-works/pi-tui";
import { clockTime } from "../../core/time.ts";
import { formatEta, STAGE_LABELS } from "../../local/progress-view.ts";
import type { ScanProgressEvent } from "../../local/types.ts";
import type { ProgressSnapshot, StageName, StageView } from "../../review/progress.ts";
import {
	type BeeTheme,
	fitLine,
	honeycombSpinner,
	progressBar,
	renderCard,
	renderKeyBar,
	safeInline,
	splitRow,
} from "../theme.ts";

export type LiveCallbacks = {
	getTheme: () => BeeTheme;
	requestRender: () => void;
	onCancelRequest: () => void;
	onShowHelp: () => void;
};

const stageLabel = (name: StageName) => {
	const raw = STAGE_LABELS[name];
	return raw.charAt(0).toUpperCase() + raw.slice(1);
};

function formatClock(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const m = Math.floor(totalSec / 60);
	const s = totalSec % 60;
	if (m >= 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
	return `${m}m${String(s).padStart(2, "0")}s`;
}

export class LiveView {
	readonly root: VStack;
	readonly #cb: LiveCallbacks;
	readonly #logScroll: ScrollView;

	#title = "Reviewing…";
	#aiOn = true;
	#startedAt = Date.now();
	#tick = 0;
	#timer: ReturnType<typeof setInterval> | undefined;
	#statusLine = "preparing…";
	#scanState: ScanProgressEvent = { state: "running" };
	#snapshot: ProgressSnapshot | undefined;
	#logs: string[] = [];
	#warningCount = 0;
	#drawerOpen = false;
	#cancelArmed = false;

	constructor(cb: LiveCallbacks) {
		this.#cb = cb;

		const headerComp: Component = {
			render: (w) => this.#renderHeader(w),
			invalidate: () => {},
		};
		const funnelComp: Component = {
			render: (w) => this.#renderFunnel(w),
			invalidate: () => {},
		};
		const logInner: Component = {
			render: (w) => this.#renderLogLines(w),
			invalidate: () => {},
		};
		this.#logScroll = new ScrollView(logInner, {
			follow: "end",
			primary: true,
			overscroll: "contain",
			scrollbar: "auto",
		});
		const footerComp: Component = {
			render: (w) => [this.#renderFooter(w)],
			invalidate: () => {},
		};

		this.root = new VStack([
			{ component: headerComp, basis: "auto" },
			{ component: funnelComp, basis: "auto" },
			{
				component: this.#logScroll,
				basis: 0,
				grow: 1,
				shrink: 1,
				visible: () => this.#drawerOpen,
			},
			{ component: { render: () => [""], invalidate: () => {} }, basis: 0, grow: 1, visible: () => !this.#drawerOpen },
			{ component: footerComp, basis: 1 },
		]);
	}

	reset(opts: { title: string; ai: boolean }): void {
		this.#title = opts.title;
		this.#aiOn = opts.ai;
		this.#startedAt = Date.now();
		this.#tick = 0;
		this.#statusLine = "preparing…";
		this.#scanState = { state: "running" };
		this.#snapshot = undefined;
		this.#logs = [];
		this.#warningCount = 0;
		this.#drawerOpen = false;
		this.#cancelArmed = false;
		this.startTicker();
		this.#cb.requestRender();
	}

	startTicker(): void {
		this.stopTicker();
		this.#timer = setInterval(() => {
			this.#tick++;
			this.#cb.requestRender();
		}, 400);
	}

	stopTicker(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	onProgress(line: string): void {
		const clean = safeInline(line);
		this.#statusLine = clean;
		this.#appendLog(`· ${clean}`);
		this.#cb.requestRender();
	}

	onScanProgress(ev: ScanProgressEvent): void {
		this.#scanState = ev;
		this.#cb.requestRender();
	}

	onSnapshot(snap: ProgressSnapshot): void {
		this.#snapshot = snap;
		this.#cb.requestRender();
	}

	onLogLine(formatted: string): void {
		const trimmed = formatted.trimEnd();
		if (!trimmed) return;
		if (trimmed.startsWith("⚠") || trimmed.startsWith("✖")) this.#warningCount++;
		this.#appendLog(trimmed);
		this.#cb.requestRender();
	}

	#appendLog(line: string): void {
		this.#logs.push(safeInline(line));
		if (this.#logs.length > 300) this.#logs.splice(0, this.#logs.length - 300);
	}

	handleInput(data: string): boolean {
		if (isKeyRelease(data)) return true;
		if (matchesKey(data, "shift+l")) {
			this.#drawerOpen = !this.#drawerOpen;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "c")) {
			if (this.#cancelArmed) {
				this.#cancelArmed = false;
				this.#cb.onCancelRequest();
			} else {
				this.#cancelArmed = true;
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "escape") && this.#cancelArmed) {
			this.#cancelArmed = false;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "?")) {
			this.#cb.onShowHelp();
			return true;
		}
		return false;
	}

	#renderHeader(width: number): string[] {
		const theme = this.#cb.getTheme();
		const elapsed = formatClock(this.#snapshot?.elapsedMs ?? Date.now() - this.#startedAt);
		const spin = honeycombSpinner(this.#tick, theme);
		const left = `${spin}  ${theme.honeyBold("bumblebee")} ${theme.muted("·")} ${theme.bold(safeInline(this.#title))}`;
		const rightParts: string[] = [theme.muted(elapsed)];
		if (this.#snapshot?.wait) {
			rightParts.push(theme.warning(`paused until ${clockTime(this.#snapshot.wait.until, { timeZone: "local" })}`));
		} else if (this.#snapshot?.eta) {
			rightParts.push(theme.honey(formatEta(this.#snapshot.eta)));
		}
		return [splitRow(left, rightParts.join("  ·  "), width), theme.border("─".repeat(Math.max(1, width)))];
	}

	#renderStageRow(label: string, s: StageView, width: number, theme: BeeTheme): string {
		const barW = Math.max(8, Math.min(20, width - 44));
		const name = fitLine(theme.text(label), 14);
		if (s.state === "cached") {
			return `${name} ${progressBar(1, barW, theme)}  ${theme.success("✓ stored")}`;
		}
		if (s.state === "done") {
			const count = s.total !== undefined ? `${s.settled}/${s.total}` : "";
			const fail = s.failed ? theme.danger(` (${s.failed} failed)`) : "";
			return `${name} ${progressBar(1, barW, theme)}  ${theme.success(`✓ ${count}`)}${fail}`;
		}
		if (s.files) {
			const ratio = s.files.total ? s.files.done / s.files.total : 0.35;
			return `${name} ${progressBar(ratio, barW, theme)}  ${theme.honey(`${s.files.done}/${s.files.total ?? "?"} files`)}`;
		}
		if (s.total !== undefined && s.total > 0) {
			const ratio = s.settled / s.total;
			const running = s.running ? theme.muted(` (${s.running} active)`) : "";
			return `${name} ${progressBar(ratio, barW, theme)}  ${theme.honey(`${s.settled}/${s.total}`)}${running}`;
		}
		const stateTxt = s.state === "running" ? theme.honey("running…") : theme.dim("waiting");
		return `${name} ${progressBar(s.state === "running" ? 0.25 : 0, barW, theme)}  ${stateTxt}`;
	}

	#renderFunnel(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(24, width - 4);
		const lines: string[] = [];

		lines.push(fitLine(theme.muted(safeInline(this.#statusLine)), innerW));
		lines.push("");

		// Step 1: Deterministic Scanners + Stage 1 AI
		lines.push(theme.honeyBold("Step 1 · Find"));
		const barW = Math.max(8, Math.min(20, innerW - 44));
		const scanLabel = fitLine(theme.text("Scanners"), 14);
		const scanStatus =
			this.#scanState.state === "done"
				? `${progressBar(1, barW, theme)}  ${theme.success("✓ done")}${this.#scanState.findings ? theme.warning(` · ${this.#scanState.findings} finding(s)`) : ""}`
				: this.#scanState.state === "failed"
					? `${progressBar(1, barW, theme)}  ${theme.dangerBold("✖ failed")}`
					: `${progressBar(0.35, barW, theme)}  ${theme.honey("scanning…")}`;
		lines.push(`  ${scanLabel} ${scanStatus}`);

		const stages = this.#snapshot?.stages ?? [];
		const byName = new Map<StageName, StageView>(stages.map((s) => [s.name, s]));

		if (this.#aiOn) {
			for (const name of ["precision", "hunt", "design", "checks"] as const) {
				const st = byName.get(name);
				if (st && st.total !== 0) lines.push(`  ${this.#renderStageRow(stageLabel(name), st, innerW - 2, theme)}`);
			}
			lines.push("");
			lines.push(theme.honeyBold("Step 2 · Verify"));
			const ver = byName.get("verify");
			if (ver && ver.total !== 0) {
				lines.push(
					`  ${this.#renderStageRow("Verifier", ver, innerW - 2, theme)}${ver.note ? theme.muted(` · ${safeInline(ver.note)}`) : ""}`,
				);
			} else {
				lines.push(`  ${theme.dim("waiting for Stage 1 claims…")}`);
			}
			lines.push("");
			lines.push(theme.honeyBold("Step 3 · Merge"));
			const cons = byName.get("consolidate");
			if (cons && cons.total !== 0) {
				lines.push(`  ${this.#renderStageRow("Consolidator", cons, innerW - 2, theme)}`);
			} else {
				lines.push(`  ${theme.dim("waiting for verification…")}`);
			}
		} else {
			lines.push(
				`  ${theme.dim("AI review disabled (--no-ai) — running security scanners & deterministic checks only")}`,
			);
		}

		const facts: string[] = [];
		if (this.#snapshot?.candidates) facts.push(`${this.#snapshot.candidates} candidate(s)`);
		if (this.#snapshot?.reused) facts.push(`${this.#snapshot.reused} reused`);
		if (this.#snapshot && this.#snapshot.usd >= 0.01) facts.push(`~$${this.#snapshot.usd.toFixed(2)}`);
		if (this.#warningCount > 0) facts.push(theme.warning(`${this.#warningCount} warning(s) [L]`));

		lines.push("");
		const reading = this.#snapshot?.reading ? theme.info(`reading ${safeInline(this.#snapshot.reading)}`) : "";
		lines.push(splitRow(reading || theme.dim("working…"), facts.join("  ·  "), innerW));

		if (this.#snapshot?.wait) {
			lines.push("");
			lines.push(
				theme.warning(
					`▲ Rate-limited (${safeInline(this.#snapshot.wait.why)}) — waiting until ${clockTime(this.#snapshot.wait.until, { timeZone: "local" })}`,
				),
			);
		}
		if (this.#cancelArmed) {
			lines.push("");
			lines.push(
				theme.warning("Press [c] again to cancel review (finished stages stay checkpointed), or [Esc] to continue."),
			);
		}

		return renderCard({
			title: theme.honeyBold("Review Pipeline"),
			rightTitle: this.#drawerOpen ? theme.dim("[L] hide log") : theme.dim("[L] show log"),
			lines,
			width,
			focused: true,
			theme,
		});
	}

	#renderLogLines(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(20, width - 4);
		const body =
			this.#logs.length === 0
				? [theme.dim("No log messages yet.")]
				: this.#logs.map((l) => {
						if (l.startsWith("✖")) return fitLine(theme.danger(l), innerW);
						if (l.startsWith("⚠")) return fitLine(theme.warning(l), innerW);
						return fitLine(theme.muted(l), innerW);
					});
		return renderCard({ title: theme.muted("Activity & Warnings"), lines: body, width, theme });
	}

	#renderFooter(width: number): string {
		const theme = this.#cb.getTheme();
		return renderKeyBar(
			[
				{ key: "L", label: this.#drawerOpen ? "hide log" : "show log" },
				{ key: "c", label: this.#cancelArmed ? "confirm cancel" : "cancel" },
				{ key: "?", label: "help" },
			],
			width,
			theme,
		);
	}
}
