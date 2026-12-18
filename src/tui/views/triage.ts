/**
 * Screen 3 — Tabbed Triage Workspace (Findings / Design / Scans & Setup).
 * Supports responsive split layout (>=96 cols) and list-first focus-expand (<96 cols),
 * fast keep/drop/note triage over `src/local/triage.ts`, captured code/diff context,
 * `$EDITOR` jump, Design Review Markdown with include/exclude toggle, and Export Fix-Spec.
 */
import {
	type Component,
	fuzzyFilter,
	HStack,
	isKeyRelease,
	Markdown,
	matchesKey,
	ScrollView,
	truncateToWidth,
	VStack,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { FixSpecItem } from "../../local/fix-spec.ts";
import {
	collectReportFindings,
	cycleDecision,
	initialTriageState,
	isActionableTier,
	keepAllUndecided,
	type PriorMatch,
	setDecision,
	setNote,
	toggleDesign,
	triageCounts,
	type TriagedFinding,
	type TriageState,
} from "../../local/triage.ts";
import type { LocalReport } from "../../local/types.ts";
import {
	accentSection,
	type BeeTheme,
	confidenceMeter,
	decisionBadge,
	fitLine,
	renderCard,
	renderKeyBar,
	safeInline,
	safeMultiline,
	severityBadge,
	splitRow,
} from "../theme.ts";

export type TriageTab = "findings" | "design" | "scans";
export type FilterTierMode = "actionable" | "with-low" | "all";

export type TriageCallbacks = {
	getTheme: () => BeeTheme;
	requestRender: () => void;
	onSaveTriage: (triage: TriageState) => void;
	onEditNote: (finding: TriagedFinding, currentNote: string, onSaved: (text: string) => void) => void;
	onSearchPrompt: (currentQuery: string, onApply: (query: string) => void) => void;
	onExport: (opts: { report: LocalReport; items: FixSpecItem[]; includeDesign: boolean; triage: TriageState }) => void;
	onOpenEditor: (finding: TriagedFinding) => void;
	onOpenSetup: () => void;
	onBackHome: () => void;
	onShowHelp: () => void;
	onQuit: () => void;
};

const FILTER_CYCLE: readonly FilterTierMode[] = ["actionable", "with-low", "all"];
const FILTER_LABEL: Record<FilterTierMode, string> = {
	actionable: "Med+",
	"with-low": "+Low",
	all: "+All",
};

export class TriageView {
	readonly root: VStack;
	readonly #cb: TriageCallbacks;
	readonly #leftScroll: ScrollView;
	readonly #rightScroll: ScrollView;
	readonly #designScroll: ScrollView;
	readonly #scansScroll: ScrollView;

	#report: LocalReport | undefined;
	#triage: TriageState = { version: 1, updatedAt: 0, decisions: {}, notes: {}, includeDesign: false };
	#allFindings: TriagedFinding[] = [];
	#priorStatuses: ReadonlyMap<string, PriorMatch["status"]> = new Map();
	#tab: TriageTab = "findings";
	#filterMode: FilterTierMode = "actionable";
	#searchQuery = "";
	#selectedIdx = 0;
	#narrowDetailOpen = false;
	#lastWidth = 120;
	#cachedDesignMd: { text: string; scheme: string; md: Markdown } | undefined;
	#cachedBodyMd: { key: string; scheme: string; md: Markdown } | undefined;

	constructor(cb: TriageCallbacks) {
		this.#cb = cb;

		const headerComp: Component = { render: (w) => this.#renderHeader(w), invalidate: () => {} };
		const leftComp: Component = { render: (w) => this.#renderFindingList(w), invalidate: () => {} };
		const rightComp: Component = { render: (w) => this.#renderFindingDetail(w), invalidate: () => {} };
		const designComp: Component = { render: (w) => this.#renderDesign(w), invalidate: () => {} };
		const scansComp: Component = { render: (w) => this.#renderScans(w), invalidate: () => {} };
		const footerComp: Component = { render: (w) => [this.#renderFooter(w)], invalidate: () => {} };

		this.#leftScroll = new ScrollView(leftComp, { overscroll: "contain", scrollbar: "auto" });
		this.#rightScroll = new ScrollView(rightComp, { primary: true, overscroll: "contain", scrollbar: "auto" });
		this.#designScroll = new ScrollView(designComp, { primary: true, overscroll: "contain", scrollbar: "auto" });
		this.#scansScroll = new ScrollView(scansComp, { primary: true, overscroll: "contain", scrollbar: "auto" });

		const findingsSplit = new HStack(
			[
				{
					component: this.#leftScroll,
					basis: 0,
					grow: 4,
					shrink: 1,
					visible: (vp) => vp.width >= 96 || !this.#narrowDetailOpen,
				},
				{
					component: this.#rightScroll,
					basis: 0,
					grow: 6,
					shrink: 1,
					visible: (vp) => vp.width >= 96 || this.#narrowDetailOpen,
				},
			],
			{ gap: 1 },
		);

		this.root = new VStack([
			{ component: headerComp, basis: "auto" },
			{ component: findingsSplit, basis: 0, grow: 1, shrink: 1, visible: () => this.#tab === "findings" },
			{ component: this.#designScroll, basis: 0, grow: 1, shrink: 1, visible: () => this.#tab === "design" },
			{ component: this.#scansScroll, basis: 0, grow: 1, shrink: 1, visible: () => this.#tab === "scans" },
			{ component: footerComp, basis: 1 },
		]);
	}

	load(report: LocalReport, triage?: TriageState, priorStatuses?: ReadonlyMap<string, PriorMatch["status"]>): void {
		this.#report = report;
		this.#allFindings = collectReportFindings(report);
		this.#triage = triage ?? initialTriageState(report);
		this.#priorStatuses = priorStatuses ?? new Map();
		this.#tab = "findings";
		this.#filterMode = "actionable";
		this.#searchQuery = "";
		this.#selectedIdx = 0;
		if (this.#priorStatuses.size > 0) {
			const visible = this.#visibleFindings();
			if (visible[0] && this.#triage.decisions[visible[0].fp] === "drop") {
				const firstUndecided = visible.findIndex((f) => this.#triage.decisions[f.fp] === undefined);
				if (firstUndecided > 0) this.#selectedIdx = firstUndecided;
			}
		}
		this.#narrowDetailOpen = false;
		this.#cachedDesignMd = undefined;
		this.#cachedBodyMd = undefined;
		this.#leftScroll.scrollToStart();
		this.#rightScroll.scrollToStart();
		this.#designScroll.scrollToStart();
		this.#scansScroll.scrollToStart();
		this.#cb.requestRender();
	}

	updateTriage(triage: TriageState): void {
		this.#triage = triage;
		this.#cb.requestRender();
	}

	#visibleFindings(): TriagedFinding[] {
		const byTier = this.#allFindings.filter((f) => {
			if (this.#filterMode === "actionable") return isActionableTier(f.tier);
			if (this.#filterMode === "with-low") return isActionableTier(f.tier) || f.tier === "low";
			return true;
		});
		const q = this.#searchQuery.trim();
		if (!q) return byTier;
		return fuzzyFilter(byTier, q, (f) => `${f.title} ${f.path} ${f.severity} ${f.source}`);
	}

	#selected(): TriagedFinding | undefined {
		const list = this.#visibleFindings();
		if (list.length === 0) return undefined;
		const idx = Math.max(0, Math.min(list.length - 1, this.#selectedIdx));
		return list[idx];
	}

	#commitTriage(next: TriageState): void {
		this.#triage = next;
		this.#cb.onSaveTriage(next);
		this.#cb.requestRender();
	}

	#ensureSelectedVisible(): void {
		const vh = this.#leftScroll.viewportHeight;
		if (vh <= 0) return;
		// Inside the card: row 0 top border, row 1 filter bar, row 2 divider -> finding `i` occupies rows `3 + i*2`..`4 + i*2`
		const topRow = 3 + this.#selectedIdx * 2;
		const bottomRow = topRow + 1;
		const cur = this.#leftScroll.scrollTop;
		if (this.#selectedIdx === 0) {
			this.#leftScroll.scrollToStart();
		} else if (topRow < cur) {
			this.#leftScroll.scrollTo(Math.max(0, topRow - 1));
		} else if (bottomRow >= cur + vh) {
			this.#leftScroll.scrollTo(bottomRow - vh + 2);
		}
	}

	#advanceToNextUndecided(): void {
		const list = this.#visibleFindings();
		if (list.length === 0) return;
		for (let i = this.#selectedIdx + 1; i < list.length; i++) {
			const f = list[i];
			if (f && this.#triage.decisions[f.fp] === undefined) {
				this.#selectedIdx = i;
				this.#ensureSelectedVisible();
				this.#rightScroll.scrollToStart();
				return;
			}
		}
		if (this.#selectedIdx + 1 < list.length) {
			this.#selectedIdx++;
			this.#ensureSelectedVisible();
			this.#rightScroll.scrollToStart();
		}
	}

	#exportNow(): void {
		if (!this.#report) return;
		const items: FixSpecItem[] = this.#allFindings
			.filter((f) => this.#triage.decisions[f.fp] === "keep")
			.map((finding) => {
				const note = this.#triage.notes[finding.fp];
				const iterationStatus = this.#priorStatuses.get(finding.fp);
				return { finding, ...(note ? { note } : {}), ...(iterationStatus ? { iterationStatus } : {}) };
			});
		this.#cb.onExport({
			report: this.#report,
			items,
			includeDesign: this.#triage.includeDesign,
			triage: this.#triage,
		});
	}

	handleInput(data: string): boolean {
		if (isKeyRelease(data)) return true;

		if (matchesKey(data, "1")) {
			this.#tab = "findings";
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "2")) {
			this.#tab = "design";
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "3")) {
			this.#tab = "scans";
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "w")) {
			this.#exportNow();
			return true;
		}
		if (matchesKey(data, "s")) {
			this.#cb.onOpenSetup();
			return true;
		}
		if (matchesKey(data, "?")) {
			this.#cb.onShowHelp();
			return true;
		}
		if (matchesKey(data, "q")) {
			this.#cb.onQuit();
			return true;
		}
		if (matchesKey(data, "backspace")) {
			this.#cb.onBackHome();
			return true;
		}
		// Esc clears active narrow detail (only when narrow) or search filter — never accidentally ejects to Home
		if (matchesKey(data, "escape")) {
			if (this.#lastWidth < 96 && this.#narrowDetailOpen) {
				this.#narrowDetailOpen = false;
				this.#cb.requestRender();
				return true;
			}
			if (this.#searchQuery) {
				this.#searchQuery = "";
				this.#selectedIdx = 0;
				this.#ensureSelectedVisible();
				this.#cb.requestRender();
				return true;
			}
			return true;
		}

		// Explicit half-page scrolling (Ctrl+d / Ctrl+u have no default keys in pi-tui 1.5.2)
		const activeScroll =
			this.#tab === "findings"
				? this.#lastWidth < 96 && !this.#narrowDetailOpen
					? this.#leftScroll
					: this.#rightScroll
				: this.#tab === "design"
					? this.#designScroll
					: this.#scansScroll;
		if (matchesKey(data, "ctrl+d")) {
			activeScroll.scrollBy(Math.max(4, Math.floor(activeScroll.viewportHeight / 2)));
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "ctrl+u")) {
			activeScroll.scrollBy(-Math.max(4, Math.floor(activeScroll.viewportHeight / 2)));
			this.#cb.requestRender();
			return true;
		}

		if (this.#tab === "design") {
			if (matchesKey(data, "space") || matchesKey(data, "y")) {
				this.#commitTriage(toggleDesign(this.#triage));
				return true;
			}
			if (matchesKey(data, "down") || matchesKey(data, "j")) {
				this.#designScroll.scrollBy(2);
				this.#cb.requestRender();
				return true;
			}
			if (matchesKey(data, "up") || matchesKey(data, "k")) {
				this.#designScroll.scrollBy(-2);
				this.#cb.requestRender();
				return true;
			}
			return false;
		}

		if (this.#tab === "scans") {
			if (matchesKey(data, "down") || matchesKey(data, "j")) {
				this.#scansScroll.scrollBy(2);
				this.#cb.requestRender();
				return true;
			}
			if (matchesKey(data, "up") || matchesKey(data, "k")) {
				this.#scansScroll.scrollBy(-2);
				this.#cb.requestRender();
				return true;
			}
			return false;
		}

		// Tab 1: Findings
		const list = this.#visibleFindings();
		if (matchesKey(data, "tab") || matchesKey(data, "enter")) {
			if (this.#lastWidth < 96) {
				this.#narrowDetailOpen = !this.#narrowDetailOpen;
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			if (list.length > 0) {
				this.#selectedIdx = Math.min(list.length - 1, this.#selectedIdx + 1);
				this.#ensureSelectedVisible();
				this.#rightScroll.scrollToStart();
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (list.length > 0) {
				this.#selectedIdx = Math.max(0, this.#selectedIdx - 1);
				this.#ensureSelectedVisible();
				this.#rightScroll.scrollToStart();
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "f")) {
			const idx = FILTER_CYCLE.indexOf(this.#filterMode);
			this.#filterMode = FILTER_CYCLE[(idx + 1) % FILTER_CYCLE.length] ?? "actionable";
			this.#selectedIdx = 0;
			this.#ensureSelectedVisible();
			this.#rightScroll.scrollToStart();
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "/")) {
			this.#cb.onSearchPrompt(this.#searchQuery, (q) => {
				this.#searchQuery = q;
				this.#selectedIdx = 0;
				this.#ensureSelectedVisible();
				this.#rightScroll.scrollToStart();
				this.#cb.requestRender();
			});
			return true;
		}

		const cur = this.#selected();
		if (!cur) return false;

		if (matchesKey(data, "y")) {
			this.#commitTriage(setDecision(this.#triage, cur.fp, "keep"));
			this.#advanceToNextUndecided();
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "x")) {
			this.#commitTriage(setDecision(this.#triage, cur.fp, "drop"));
			this.#advanceToNextUndecided();
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "space") || matchesKey(data, "u")) {
			this.#commitTriage(cycleDecision(this.#triage, cur.fp));
			return true;
		}
		if (matchesKey(data, "shift+a")) {
			this.#commitTriage(keepAllUndecided(this.#triage, list));
			return true;
		}
		if (matchesKey(data, "n")) {
			this.#cb.onEditNote(cur, this.#triage.notes[cur.fp] ?? "", (text) => {
				this.#commitTriage(setNote(this.#triage, cur.fp, text));
			});
			return true;
		}
		if (matchesKey(data, "e")) {
			this.#cb.onOpenEditor(cur);
			return true;
		}
		return false;
	}

	#renderHeader(width: number): string[] {
		this.#lastWidth = width;
		const theme = this.#cb.getTheme();
		if (!this.#report) return [fitLine(theme.muted("No review loaded."), width)];
		const r = this.#report;
		const counts = triageCounts(r, this.#triage);
		const gate =
			r.gate.conclusion === "success"
				? theme.successBold("✓ Gate")
				: r.gate.conclusion === "failure"
					? theme.dangerBold("✖ Gate")
					: theme.muted("· Gate");
		const scopeTag =
			r.scope && r.scope !== "committed" ? theme.honey(` [${r.scope === "working-tree" ? "WIP" : "uncomm"}]`) : "";
		const deltaTag = r.incremental ? theme.info(` [Δ ${r.incremental.deltaFiles}/${r.incremental.totalFiles}]`) : "";
		const line1 = splitRow(
			`${theme.honeyBold("⬢")} ${theme.bold(`${r.base.ref}..${r.head.ref}`)}${scopeTag}${deltaTag}  ${gate}  ${confidenceMeter(r.confidence.band, theme)}`,
			`${theme.success(`${counts.kept} keep`)} · ${theme.muted(`${counts.dropped} drop`)} · ${theme.dim(`${counts.undecided} todo`)}`,
			width,
		);

		const tabBtn = (id: TriageTab, num: string, label: string) =>
			this.#tab === id ? theme.honeyPill(` ${num} ${label} `) : theme.muted(` [${num}] ${label} `);
		const designTag = this.#triage.includeDesign ? "✓" : "";
		const tabs = [
			tabBtn("findings", "1", `Findings (${counts.actionableTotal})`),
			tabBtn("design", "2", `Design${designTag ? " ✓" : ""}`),
			tabBtn("scans", "3", "Scans & Setup"),
		].join(" ");
		const exportCta =
			counts.kept > 0 || this.#triage.includeDesign
				? theme.honeyBold(`[w] Export (${counts.kept} kept${this.#triage.includeDesign ? "+design" : ""})`)
				: theme.dim("[w] Export");

		return [line1, splitRow(tabs, exportCta, width), theme.border("─".repeat(Math.max(1, width)))];
	}

	#renderFindingList(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(16, width - 4);
		const list = this.#visibleFindings();
		const lines: string[] = [];

		// Compact filter bar
		const filterBar = splitRow(
			`${theme.muted("Filter:")} ${theme.honeyBold(FILTER_LABEL[this.#filterMode])} ${theme.dim("[f]")}`,
			this.#searchQuery ? theme.info(`/${this.#searchQuery}`) : theme.dim("[/] search"),
			innerW,
		);
		lines.push(filterBar);
		lines.push(theme.border("─".repeat(innerW)));

		if (this.#allFindings.length === 0) {
			const r = this.#report;
			lines.push("");
			if (r && r.gate.conclusion === "failure") {
				lines.push(theme.dangerBold("✖ Merge gate failed (0 code findings)."));
				lines.push(theme.muted("A required scanner or check did not complete — inspect tab [3]."));
			} else if (r && !r.aiCoverage.full) {
				lines.push(theme.warning("▲ 0 findings (partial review coverage)."));
				lines.push(theme.muted("Not all stages ran — check coverage details in tab [3]."));
			} else {
				lines.push(theme.successBold("🍯 All clear! Zero findings reported."));
				lines.push(theme.muted("Merge gate passed and reviewers found nothing to flag."));
			}
			return renderCard({ title: theme.honeyBold("Findings"), lines, width, focused: true, theme });
		}

		if (list.length === 0) {
			lines.push("");
			lines.push(theme.muted("No findings match the current filter."));
			lines.push(theme.dim("Press [f] to include Low / funnel findings, or [Esc] to clear search."));
			return renderCard({ title: theme.honeyBold("Findings"), lines, width, focused: true, theme });
		}

		const safeIdx = Math.max(0, Math.min(list.length - 1, this.#selectedIdx));
		for (let i = 0; i < list.length; i++) {
			const f = list[i];
			if (!f) continue;
			const sel = i === safeIdx;
			const cursor = sel ? theme.honeyBold("▸ ") : "  ";
			const dec = decisionBadge(this.#triage.decisions[f.fp], theme);
			const sev = severityBadge(f.severity, f.blocking, theme);
			const noteIcon = this.#triage.notes[f.fp] ? theme.honey(" ✎") : "";
			const row1 = splitRow(`${cursor}${sev} ${theme.text(safeInline(f.title))}${noteIcon}`, dec, innerW);
			const loc = `    ${theme.dim(`${safeInline(f.path)}:${f.line}${f.endLine > f.line ? `-${f.endLine}` : ""}`)}`;
			const iterStatus = this.#priorStatuses.get(f.fp);
			const row2 =
				iterStatus === "new"
					? splitRow(loc, theme.info("new"), innerW)
					: iterStatus === "persisting"
						? splitRow(loc, theme.dim("persisting"), innerW)
						: loc;
			lines.push(sel ? theme.selectedRow(fitLine(row1, innerW)) : fitLine(row1, innerW));
			lines.push(fitLine(row2, innerW));
		}

		return renderCard({
			title: theme.honeyBold(`Findings (${list.length})`),
			lines,
			width,
			focused: true,
			theme,
		});
	}

	#renderFindingDetail(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(20, width - 4);
		const f = this.#selected();

		if (!f) {
			const r = this.#report;
			const isTrulyClean = r && r.gate.conclusion === "success" && r.aiCoverage.full;
			const lines =
				this.#allFindings.length === 0 && r
					? isTrulyClean
						? [
								"",
								theme.successBold("  🍯  All clear — ready to ship!"),
								"",
								`  ${confidenceMeter(r.confidence.band, theme)}  ${theme.text(safeInline(r.confidence.headline))}`,
								`  ${theme.muted(safeInline(r.confidence.reason))}`,
								"",
								theme.dim("  Press [2] for Design Review, [3] for Scans, or [Backspace] for Home."),
							]
						: [
								"",
								r.gate.conclusion === "failure"
									? theme.dangerBold("  ✖  Merge gate failed — check Scans & Setup [3]")
									: theme.warning("  ▲  0 findings reported, but review coverage is partial"),
								"",
								`  ${confidenceMeter(r.confidence.band, theme)}  ${theme.text(safeInline(r.confidence.headline))}`,
								`  ${theme.muted(safeInline(r.confidence.reason))}`,
								"",
								theme.dim("  Press [3] to inspect incomplete scanners or coverage gaps."),
							]
					: [theme.muted("Select a finding on the left to inspect its details and code context.")];
			return renderCard({ title: theme.honeyBold("Detail"), lines, width, theme });
		}

		const lines: string[] = [];
		const dec = decisionBadge(this.#triage.decisions[f.fp], theme);
		const sev = severityBadge(f.severity, f.blocking, theme);
		lines.push(splitRow(`${sev} ${theme.bold(safeInline(f.title))}`, dec, innerW));
		const range = f.endLine > f.line ? `${f.line}-${f.endLine}` : `${f.line}`;
		const iterStatus = this.#priorStatuses.get(f.fp);
		const metaBits = [
			theme.info(`${safeInline(f.path)}:${range}`),
			theme.muted(safeInline(f.source)),
			f.verified
				? theme.success("verified")
				: f.deterministic
					? theme.muted("deterministic")
					: theme.warning("unverified"),
			...(iterStatus === "new" ? [theme.info("new")] : iterStatus === "persisting" ? [theme.dim("persisting")] : []),
			...(f.untracked ? [theme.honey("untracked")] : []),
		].join("  ·  ");
		lines.push(fitLine(metaBits, innerW));
		if (f.note) lines.push(fitLine(theme.muted(`note: ${safeInline(f.note)}`), innerW));
		lines.push("");

		// Optional user guidance note
		const userNote = this.#triage.notes[f.fp];
		if (userNote) {
			lines.push(
				...accentSection(
					"User guidance [n]",
					wrapTextWithAnsi(theme.text(safeInline(userNote)), Math.max(10, innerW - 3)),
					innerW,
					theme.honeyBold,
					theme,
				),
			);
			lines.push("");
		}

		// Rendered Markdown explanation
		const bodyKey = `${f.fp}:${f.body.length}`;
		if (!this.#cachedBodyMd || this.#cachedBodyMd.key !== bodyKey || this.#cachedBodyMd.scheme !== theme.scheme) {
			this.#cachedBodyMd = {
				key: bodyKey,
				scheme: theme.scheme,
				md: new Markdown(safeMultiline(f.body.trim() || f.title), 0, 0, theme.markdown),
			};
		}
		lines.push(...this.#cachedBodyMd.md.render(innerW));

		// Captured code/diff snippet
		if (f.context && f.context.lines.length > 0) {
			lines.push("");
			const codeLines = f.context.lines.map((cl) => {
				const inTarget = cl.no >= f.line && cl.no <= Math.max(f.line, f.endLine);
				const mark = inTarget ? theme.honeyBold("▸") : " ";
				const num = theme.dim(String(cl.no).padStart(4, " "));
				const diffCol = cl.diff === "+" ? theme.diffAdd("+") : cl.diff === "-" ? theme.diffDel("-") : " ";
				const cleanText = safeInline(cl.text);
				const codeText = inTarget ? theme.bold(cleanText) : theme.text(cleanText);
				return truncateToWidth(`${mark}${num} ${diffCol} ${codeText}`, Math.max(10, innerW - 3));
			});
			lines.push(...accentSection("Code context [e] editor", codeLines, innerW, theme.info, theme));
		}

		// Suggested fix
		if (f.suggestion?.trim()) {
			lines.push("");
			const sugLines = safeMultiline(f.suggestion.trim())
				.split("\n")
				.slice(0, 24)
				.map((l) => truncateToWidth(theme.success(l), Math.max(10, innerW - 3)));
			lines.push(...accentSection("Suggested fix", sugLines, innerW, theme.successBold, theme));
		}

		return renderCard({
			title: theme.honeyBold("Finding Detail"),
			rightTitle: theme.dim("[y] keep  [x] drop  [n] note  [e] editor"),
			lines,
			width,
			theme,
		});
	}

	#renderDesign(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(20, width - 4);
		const d = this.#report?.design;
		const lines: string[] = [];

		const togglePill = this.#triage.includeDesign
			? theme.successBold("✓ Included in fix-spec [Space]")
			: theme.muted("· Excluded from fix-spec [Space]");
		lines.push(splitRow(theme.bold(`Design Review (${d?.status ?? "disabled"})`), togglePill, innerW));
		lines.push(theme.border("─".repeat(innerW)));

		if (d?.markdown?.trim()) {
			if (
				!this.#cachedDesignMd ||
				this.#cachedDesignMd.text !== d.markdown ||
				this.#cachedDesignMd.scheme !== theme.scheme
			) {
				this.#cachedDesignMd = {
					text: d.markdown,
					scheme: theme.scheme,
					md: new Markdown(safeMultiline(d.markdown), 0, 0, theme.markdown),
				};
			}
			lines.push(...this.#cachedDesignMd.md.render(innerW));
		} else {
			lines.push("");
			lines.push(
				theme.muted(
					d?.detail ? `No design review output: ${safeInline(d.detail)}` : "Design review did not run for this review.",
				),
			);
		}

		return renderCard({ title: theme.honeyBold("Design Review"), lines, width, focused: true, theme });
	}

	#renderScans(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(20, width - 4);
		const r = this.#report;
		if (!r) return [];
		const lines: string[] = [];

		lines.push(theme.honeyBold("Scanners"));
		if (r.scans.length === 0) {
			lines.push(theme.muted("  None ran."));
		} else {
			for (const sc of r.scans) {
				const icon =
					sc.completion === "ok"
						? theme.success("✓")
						: sc.completion === "skipped"
							? theme.muted("·")
							: theme.dangerBold("✖");
				const sec = sc.security ? theme.dim(" (security)") : "";
				const fTxt = sc.findings ? theme.warning(` · ${sc.findings} finding(s)`) : "";
				const detail = sc.completion !== "ok" && sc.detail ? theme.muted(` — ${safeInline(sc.detail)}`) : "";
				lines.push(
					fitLine(`  ${icon} ${theme.text(safeInline(sc.scanner))}${sec}: ${sc.completion}${fTxt}${detail}`, innerW),
				);
			}
		}

		lines.push("");
		lines.push(theme.honeyBold("AI & Coverage"));
		const aiModels = r.ai.models.map((m) => safeInline(m));
		const aiDetail = r.ai.detail ? safeInline(r.ai.detail) : "";
		lines.push(
			fitLine(
				`  Status: ${safeInline(r.ai.status)}${aiModels.length ? ` (${aiModels.join(", ")})` : ""}${aiDetail ? ` — ${aiDetail}` : ""}`,
				innerW,
			),
		);
		if (!r.aiCoverage.full && r.aiCoverage.reasons.length > 0) {
			const cleanReasons = r.aiCoverage.reasons.map((reason) => safeInline(reason)).join("; ");
			lines.push(fitLine(`  ${theme.warning(`Partial coverage: ${cleanReasons}`)}`, innerW));
		}
		if (r.measured?.timings) {
			const mins = Math.round(r.measured.timings.totalMs / 60_000);
			lines.push(fitLine(`  Elapsed AI time: ~${mins}m`, innerW));
		}
		if (r.incremental) {
			const inc = r.incremental;
			const parts = [`${inc.deltaFiles}/${inc.totalFiles} file(s) since ${inc.fromSha.slice(0, 7)}`];
			if (inc.rechecked) parts.push(`rechecked ${inc.rechecked}`);
			if (inc.fixed) parts.push(`${inc.fixed} fixed`);
			if (inc.stillOpen) parts.push(`${inc.stillOpen} still open`);
			lines.push(fitLine(`  ${theme.info(`Incremental: ${parts.join(" · ")}`)}`, innerW));
		}

		if (r.gaps.length > 0) {
			lines.push("");
			lines.push(theme.warning("Coverage Gaps"));
			for (const g of r.gaps) {
				lines.push(fitLine(`  · ${safeInline(g.stage)}: ${g.paths.length} file(s) — ${safeInline(g.reason)}`, innerW));
			}
		}

		if (r.skippedUntracked && r.skippedUntracked.length > 0) {
			lines.push("");
			lines.push(theme.muted("Skipped Untracked Files (safety guard)"));
			for (const p of r.skippedUntracked.slice(0, 15)) lines.push(fitLine(`  · ${safeInline(p)}`, innerW));
		}

		if (r.policyWarning) {
			lines.push("");
			lines.push(...wrapTextWithAnsi(theme.warning(`Policy notice: ${safeInline(r.policyWarning)}`), innerW));
		}

		if (r.problems.length > 0) {
			lines.push("");
			lines.push(theme.warning("Setup Warnings (press [s] for Setup & OSV Refresh)"));
			for (const p of r.problems) {
				lines.push(fitLine(`  ▲ ${safeInline(p.what)}`, innerW));
				lines.push(fitLine(`    ${theme.muted(`fix: ${safeInline(p.fix)}`)}`, innerW));
			}
		}

		return renderCard({ title: theme.honeyBold("Scans, Coverage & Setup"), lines, width, focused: true, theme });
	}

	#renderFooter(width: number): string {
		const theme = this.#cb.getTheme();
		const hints =
			this.#tab === "findings"
				? [
						{ key: "y", label: "keep" },
						{ key: "x", label: "drop" },
						{ key: "Space", label: "toggle" },
						{ key: "n", label: "note" },
						{ key: "e", label: "editor" },
						{ key: "f", label: "filter" },
						{ key: "w", label: "export" },
						{ key: "Bksp", label: "home" },
						{ key: "?", label: "help" },
					]
				: this.#tab === "design"
					? [
							{ key: "Space", label: "toggle include" },
							{ key: "w", label: "export" },
							{ key: "Bksp", label: "home" },
							{ key: "?", label: "help" },
						]
					: [
							{ key: "s", label: "setup / OSV" },
							{ key: "w", label: "export" },
							{ key: "Bksp", label: "home" },
							{ key: "?", label: "help" },
						];
		return renderKeyBar(hints, width, theme);
	}
}
