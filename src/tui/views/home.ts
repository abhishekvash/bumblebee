/**
 * Screen 1 — Home / Launch + Recent & Resumable Reviews.
 * Calm, 1-Enter-to-review launcher with collapsed advanced options, compact health callout,
 * pinned resumable pending runs, and persisted review history.
 */
import { type Component, isKeyRelease, matchesKey, ScrollView, VStack, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ReviewHistoryEntry } from "../../local/history.ts";
import type { LocalStatusReport } from "../../local/preflight.ts";
import { defaultLocalScope, type RangePreview, type RepoInspection } from "../../local/repo.ts";
import { isPendingRunStale, type PendingRunInfo, resumeParamsFor } from "../../local/run.ts";
import type { LocalReviewScope } from "../../local/types.ts";
import { type BeeTheme, confidenceMeter, fitLine, relativeTime, renderCard, renderKeyBar, splitRow } from "../theme.ts";

export type LaunchConfig = {
	repoPath: string;
	base?: string;
	head?: string;
	scope: LocalReviewScope;
	ai: boolean;
	design: boolean;
	force: boolean;
	full?: boolean;
	wait: boolean;
	includeUntracked: boolean;
};

export type HomeCallbacks = {
	getTheme: () => BeeTheme;
	requestRender: () => void;
	onStartReview: (cfg: LaunchConfig) => void;
	onOpenHistory: (entry: ReviewHistoryEntry) => void;
	onDeleteHistory: (entry: ReviewHistoryEntry) => void;
	onDismissPending: (pending: PendingRunInfo) => void;
	onPickRepo: () => void;
	/** `policy`: in uncommitted-only scope the base only says where trusted policy is read from. */
	onPickBase: (current: string | undefined, purpose: "base" | "policy") => void;
	onPickHead: (current?: string) => void;
	onOpenSetup: () => void;
	onViewUntracked: (paths: readonly string[]) => void;
	/** The committed range a launch would review changed; answer with `setRangePreview`. */
	onRangeChanged: (range: ReviewRange | undefined) => void;
	onShowHelp: () => void;
	onQuit: () => void;
};

/** The committed range a launch reviews (`base`...`head`); `key` ties an async preview back to it. */
export type ReviewRange = { key: string; base: string; head: string };

type ListItem =
	| { kind: "pending"; run: PendingRunInfo; stale: boolean }
	| { kind: "history"; entry: ReviewHistoryEntry };

const SCOPE_LABELS: Record<LocalReviewScope, string> = {
	"working-tree": "Branch + WIP",
	"uncommitted-only": "Uncommitted only",
	committed: "Committed only",
};

const SCOPE_CYCLE: readonly LocalReviewScope[] = ["working-tree", "uncommitted-only", "committed"];

export class HomeView {
	readonly root: VStack;
	readonly #cb: HomeCallbacks;
	readonly #listScroll: ScrollView;

	#repo: RepoInspection = { kind: "not-git", path: "." };
	#status: LocalStatusReport | undefined;
	#pending: PendingRunInfo[] = [];
	#history: ReviewHistoryEntry[] = [];
	#busyStopping = false;

	#scope: LocalReviewScope = "committed";
	#baseOverride: string | undefined;
	/** Why the override was applied without the user picking it (e.g. "last used"). */
	#baseNote: string | undefined;
	#headOverride: string | undefined;
	#range: ReviewRange | undefined;
	#rangePreview: RangePreview | undefined;
	#ai = true;
	#design = true;
	#force = false;
	#full = false;
	#wait = false;
	#includeUntracked = true;
	#optionsOpen = false;
	#focusZone: "launch" | "list" = "launch";
	#selectedIdx = 0;

	constructor(cb: HomeCallbacks) {
		this.#cb = cb;

		const headerComp: Component = {
			render: (w) => this.#renderHeader(w),
			invalidate: () => {},
		};
		const launchComp: Component = {
			render: (w) => this.#renderLaunch(w),
			invalidate: () => {},
		};
		const listInner: Component = {
			render: (w) => this.#renderHistoryList(w),
			invalidate: () => {},
		};
		this.#listScroll = new ScrollView(listInner, { primary: true, overscroll: "contain", scrollbar: "auto" });
		const footerComp: Component = {
			render: (w) => [this.#renderFooter(w)],
			invalidate: () => {},
		};

		this.root = new VStack(
			[
				{ component: headerComp, basis: "auto" },
				{ component: launchComp, basis: "auto" },
				{ component: this.#listScroll, basis: 0, grow: 1, shrink: 1 },
				{ component: footerComp, basis: 1 },
			],
			{ gap: 0 },
		);
	}

	setRepo(repo: RepoInspection, opts: { preserveOverrides?: boolean } = {}): void {
		const sameRepo =
			opts.preserveOverrides &&
			this.#repo.kind === "repo" &&
			repo.kind === "repo" &&
			this.#repo.realTop === repo.realTop;
		this.#repo = repo;
		if (!sameRepo) {
			this.#baseOverride = undefined;
			this.#baseNote = undefined;
			this.#headOverride = undefined;
			this.#scope = repo.kind === "repo" ? defaultLocalScope(repo.dirty.total) : "committed";
			this.#selectedIdx = 0;
			this.#focusZone = "launch";
		}
		this.#targetChanged();
	}

	setStatus(status: LocalStatusReport): void {
		this.#status = status;
		this.#cb.requestRender();
	}

	setHistory(history: ReviewHistoryEntry[], pending: PendingRunInfo[]): void {
		this.#history = history;
		this.#pending = pending;
		const total = this.#items().length;
		if (this.#selectedIdx >= total) this.#selectedIdx = Math.max(0, total - 1);
		if (total === 0) this.#focusZone = "launch";
		this.#cb.requestRender();
	}

	setBusyStopping(busy: boolean): void {
		this.#busyStopping = busy;
		this.#cb.requestRender();
	}

	/** `note` explains a base the user didn't pick themselves (shown next to it), e.g. "last used". */
	setBaseOverride(ref: string, note?: string): void {
		this.#baseOverride = ref;
		this.#baseNote = note;
		this.#targetChanged();
	}

	setHeadOverride(ref: string): void {
		this.#headOverride = ref;
		this.#targetChanged();
	}

	/** Ignored unless `key` is still the current range (previews resolve out of order). */
	setRangePreview(key: string, preview: RangePreview): void {
		if (this.#range?.key !== key) return;
		this.#rangePreview = preview;
		this.#cb.requestRender();
	}

	/** The ref compared with, or in uncommitted-only scope the ref policy is read from. */
	#chosenBase(): string | undefined {
		return this.#baseOverride ?? (this.#repo.kind === "repo" ? this.#repo.baseRef : undefined);
	}

	#effectiveBase(): string | undefined {
		return this.#scope === "uncommitted-only" ? "HEAD" : this.#chosenBase();
	}

	#targetChanged(): void {
		const base = this.#chosenBase();
		const head = this.#scope === "committed" ? (this.#headOverride ?? "HEAD") : "HEAD";
		const range =
			this.#repo.kind === "repo" && !this.#repo.unbornHead && base && this.#scope !== "uncommitted-only"
				? { key: `${this.#repo.realTop}\0${this.#repo.headSha}\0${base}\0${head}`, base, head }
				: undefined;
		if (range?.key !== this.#range?.key) {
			this.#range = range;
			this.#rangePreview = undefined;
			this.#cb.onRangeChanged(range);
		}
		this.#cb.requestRender();
	}

	#items(): ListItem[] {
		const out: ListItem[] = [];
		const curHead = this.#repo.kind === "repo" ? this.#repo.headSha : undefined;
		for (const run of this.#pending) {
			out.push({ kind: "pending", run, stale: isPendingRunStale(run, curHead) });
		}
		for (const entry of this.#history) out.push({ kind: "history", entry });
		return out;
	}

	#buildLaunchConfig(): LaunchConfig | undefined {
		if (this.#repo.kind !== "repo" || this.#repo.unbornHead) return undefined;
		const base = this.#chosenBase();
		return {
			repoPath: this.#repo.realTop,
			...(base ? { base } : {}),
			...(this.#scope === "committed" && this.#headOverride ? { head: this.#headOverride } : {}),
			scope: this.#scope,
			ai: this.#ai,
			design: this.#design,
			force: this.#force,
			full: this.#full,
			wait: this.#wait,
			includeUntracked: this.#includeUntracked,
		};
	}

	handleInput(data: string): boolean {
		if (isKeyRelease(data)) return true;

		if (matchesKey(data, "o")) {
			this.#cb.onPickRepo();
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
		if (matchesKey(data, "l") && this.#history[0]) {
			this.#cb.onOpenHistory(this.#history[0]);
			return true;
		}
		if (matchesKey(data, "m")) {
			const idx = SCOPE_CYCLE.indexOf(this.#scope);
			this.#scope = SCOPE_CYCLE[(idx + 1) % SCOPE_CYCLE.length] ?? "working-tree";
			this.#targetChanged();
			return true;
		}
		if (matchesKey(data, "b") && this.#repo.kind === "repo") {
			this.#cb.onPickBase(this.#chosenBase(), this.#scope === "uncommitted-only" ? "policy" : "base");
			return true;
		}
		if (matchesKey(data, "shift+o")) {
			this.#optionsOpen = !this.#optionsOpen;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "a")) {
			this.#ai = !this.#ai;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "g")) {
			this.#design = !this.#design;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "w")) {
			this.#wait = !this.#wait;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "f")) {
			this.#force = !this.#force;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "shift+f")) {
			this.#full = !this.#full;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "u")) {
			this.#includeUntracked = !this.#includeUntracked;
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "v") && this.#repo.kind === "repo" && this.#repo.untrackedPaths.length > 0) {
			this.#cb.onViewUntracked(this.#repo.untrackedPaths);
			return true;
		}
		if (matchesKey(data, "shift+h") && this.#repo.kind === "repo" && this.#scope === "committed") {
			this.#cb.onPickHead(this.#headOverride ?? "HEAD");
			return true;
		}

		const items = this.#items();
		if (matchesKey(data, "tab")) {
			if (items.length > 0) {
				this.#focusZone = this.#focusZone === "launch" ? "list" : "launch";
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			if (this.#focusZone === "launch" && items.length > 0) {
				this.#focusZone = "list";
				this.#selectedIdx = 0;
			} else if (items.length > 0) {
				this.#selectedIdx = Math.min(items.length - 1, this.#selectedIdx + 1);
			}
			this.#cb.requestRender();
			return true;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (this.#focusZone === "list") {
				if (this.#selectedIdx === 0) this.#focusZone = "launch";
				else this.#selectedIdx = Math.max(0, this.#selectedIdx - 1);
				this.#cb.requestRender();
			}
			return true;
		}
		if (matchesKey(data, "d") && this.#focusZone === "list") {
			const it = items[this.#selectedIdx];
			if (it?.kind === "history") this.#cb.onDeleteHistory(it.entry);
			else if (it?.kind === "pending") this.#cb.onDismissPending(it.run);
			return true;
		}
		if (matchesKey(data, "enter")) {
			if (this.#focusZone === "launch") {
				if (this.#busyStopping) return true;
				if (this.#repo.kind !== "repo") {
					this.#cb.onPickRepo();
					return true;
				}
				const cfg = this.#buildLaunchConfig();
				if (cfg) this.#cb.onStartReview(cfg);
				return true;
			}
			const it = items[this.#selectedIdx];
			if (!it) return true;
			if (it.kind === "history") {
				this.#cb.onOpenHistory(it.entry);
			} else if (it.kind === "pending" && !this.#busyStopping) {
				const params = resumeParamsFor(it.run);
				if (params) {
					this.#cb.onStartReview({
						...params,
						wait: this.#wait,
					});
				}
			}
			return true;
		}
		return false;
	}

	#renderHeader(width: number): string[] {
		const theme = this.#cb.getTheme();
		const brand = `${theme.honeyBold("⬢ bumblebee")}`;
		let right = "";
		if (this.#status) {
			const errs = this.#status.problems.filter((p) => p.level === "error").length;
			const warns = this.#status.problems.filter((p) => p.level === "warn").length;
			right =
				errs > 0
					? theme.dangerBold(`✖ ${errs} setup error${errs === 1 ? "" : "s"} [s]`)
					: warns > 0
						? theme.warning(`▲ ${warns} setup warning${warns === 1 ? "" : "s"} [s]`)
						: theme.success("✓ ready [s]");
		} else {
			right = theme.muted("checking setup…");
		}

		let sub = "";
		if (this.#repo.kind === "repo") {
			const dirtyParts: string[] = [];
			if (this.#repo.dirty.staged) dirtyParts.push(`+${this.#repo.dirty.staged} staged`);
			if (this.#repo.dirty.unstaged) dirtyParts.push(`~${this.#repo.dirty.unstaged} mod`);
			if (this.#repo.dirty.untracked) dirtyParts.push(`?${this.#repo.dirty.untracked} untracked`);
			const dirtyBadge = dirtyParts.length ? theme.honey(` (${dirtyParts.join(", ")})`) : theme.success(" (clean)");
			sub = `${theme.bold(this.#repo.repoName)} ${theme.muted("·")} ${theme.info(this.#repo.branch)}${dirtyBadge}`;
		} else {
			sub = theme.warning(`Not a git repository: ${this.#repo.path}`);
		}

		return [splitRow(`${brand}  ${sub}`, right, width), theme.border("─".repeat(Math.max(1, width)))];
	}

	#renderLaunch(width: number): string[] {
		const theme = this.#cb.getTheme();
		const innerW = Math.max(20, width - 4);
		const lines: string[] = [];

		if (this.#repo.kind !== "repo") {
			lines.push(theme.text("Open a git repository to run a local Bumblebee review."));
			lines.push("");
			lines.push(theme.honeyPill(" ↵ Open Repository [o] "));
			return renderCard({ title: theme.honeyBold("Welcome"), lines, width, focused: true, theme });
		}

		if (this.#repo.unbornHead) {
			lines.push(theme.warning("This repository has no commits yet (unborn HEAD)."));
			lines.push(theme.muted("Make an initial commit, then press Enter to review."));
			return renderCard({ title: theme.honeyBold("Review"), lines, width, focused: true, theme });
		}

		if (this.#repo.mergeOrRebase) {
			lines.push(
				theme.warning(
					`▲ Git ${this.#repo.mergeOrRebase} in progress — working-tree snapshots may include conflict markers.`,
				),
			);
		}

		const baseTxt = this.#effectiveBase() ?? "(no base — press b)";
		const headTxt = this.#scope === "committed" ? (this.#headOverride ?? "HEAD") : "working tree";
		const untrackedNote =
			this.#scope !== "committed" && this.#repo.dirty.untracked > 0
				? this.#includeUntracked
					? ` · +${this.#repo.dirty.untracked} untracked [v]`
					: ` · ${this.#repo.dirty.untracked} untracked excluded`
				: "";
		const summary = `Review ${theme.bold(headTxt)} against ${theme.bold(baseTxt)} (${SCOPE_LABELS[this.#scope]})${untrackedNote}`;
		for (const l of wrapTextWithAnsi(theme.text(summary), innerW)) lines.push(l);
		const rangeLine = this.#renderRangeLine(theme);
		if (rangeLine) for (const l of wrapTextWithAnsi(rangeLine, innerW)) lines.push(l);

		const note = this.#baseNote ? ` ${theme.dim(`(${this.#baseNote})`)}` : "";
		const cta = this.#busyStopping
			? theme.muted(" … cleaning up previous run ")
			: this.#focusZone === "launch"
				? theme.honeyPill(" ↵ Start Review ")
				: theme.honey("[ ↵ Start Review ]");
		const quickPills = [
			`${theme.muted("mode")} ${theme.bold(SCOPE_LABELS[this.#scope])} ${theme.dim("[m]")}`,
			this.#scope === "uncommitted-only"
				? `${theme.muted("policy")} ${theme.bold(this.#chosenBase() ?? "HEAD")}${note} ${theme.dim("[b]")}`
				: `${theme.muted("base")} ${theme.bold(baseTxt)}${note} ${theme.dim("[b]")}`,
			`${theme.muted("AI")} ${this.#ai ? theme.success("on") : theme.muted("off")} ${theme.dim("[a]")}`,
			`${theme.dim(this.#optionsOpen ? "▾ options [O]" : "▸ options [O]")}`,
		].join("  ");
		lines.push("");
		lines.push(splitRow(cta, quickPills, innerW));

		if (this.#optionsOpen) {
			lines.push(theme.border("─".repeat(innerW)));
			const optRow = [
				`Design: ${this.#design ? theme.success("on") : theme.muted("off")} [g]`,
				`Wait on limit: ${this.#wait ? theme.honey("on") : theme.muted("off")} [w]`,
				`Force large: ${this.#force ? theme.warning("on") : theme.muted("off")} [f]`,
				`Full (no delta): ${this.#full ? theme.honey("on") : theme.muted("off")} [F]`,
				`Untracked: ${this.#includeUntracked ? theme.success("on") : theme.muted("off")} [u]`,
				...(this.#scope === "committed" ? [`Head: ${this.#headOverride ?? "HEAD"} [H]`] : []),
			].join("   ");
			for (const l of wrapTextWithAnsi(optRow, innerW)) lines.push(l);
		}

		// Show compact problem callout when errors exist so it's immediately obvious before pressing Enter
		const errors = this.#status?.problems.filter((p) => p.level === "error") ?? [];
		if (errors.length > 0 && this.#ai) {
			lines.push("");
			lines.push(theme.danger(`✖ ${errors[0]?.what ?? "Setup issue"} — press [s] for fix or [a] for --no-ai`));
		}

		return renderCard({
			title: theme.honeyBold("Local Review"),
			...(this.#history[0] ? { rightTitle: theme.dim(`[l] latest review`) } : {}),
			lines,
			width,
			focused: this.#focusZone === "launch",
			theme,
		});
	}

	/** One line on what the chosen base means: how much it covers, or why it can't be used. */
	#renderRangeLine(theme: BeeTheme): string | undefined {
		const p = this.#rangePreview;
		if (!this.#range || !p) return undefined;
		const base = this.#range.base;
		if (p.kind === "bad-ref") return theme.danger(`✖ ${base} isn't a commit in this repo — press [b] to pick a base`);
		if (p.kind === "unrelated") return theme.danger(`✖ ${base} shares no history with ${this.#range.head} — press [b]`);
		const wip = this.#scope === "working-tree" ? " + uncommitted changes" : "";
		if (p.commits === 0)
			return this.#scope === "working-tree"
				? theme.muted(`No commits since ${base}; uncommitted changes only`)
				: theme.warning(`▲ No commits since ${base}: nothing to review — press [b] to pick another base`);
		const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
		return theme.muted(
			`${plural(p.commits, "commit")} · ${plural(p.files, "file")} (+${p.insertions} −${p.deletions}) since merge-base ${p.mergeBase.slice(0, 7)}${wip}`,
		);
	}

	#renderHistoryList(width: number): string[] {
		const theme = this.#cb.getTheme();
		const items = this.#items();
		const innerW = Math.max(20, width - 4);
		const lines: string[] = [];

		if (items.length === 0) {
			lines.push(theme.muted("No saved reviews for this repository yet."));
			lines.push(theme.dim("Press Enter above to run your first review — completed runs appear here automatically."));
		} else {
			for (let i = 0; i < items.length; i++) {
				const it = items[i];
				if (!it) continue;
				const selected = this.#focusZone === "list" && i === this.#selectedIdx;
				const cursor = selected ? theme.honeyBold("▸ ") : "  ";
				if (it.kind === "pending") {
					const m = it.run.meta;
					const range = m ? `${m.baseRef}..${m.headRef}` : it.run.id;
					const tag = it.run.activePid
						? theme.info(`● running (pid ${it.run.activePid})`)
						: it.stale
							? theme.muted("↻ resume (tree changed)")
							: theme.honeyBold(`↻ Resume (${m?.finishedJobs ?? 0} saved)`);
					const when = theme.dim(relativeTime(it.run.updatedAt));
					const row = splitRow(`${cursor}${tag}  ${theme.text(range)}`, when, innerW);
					lines.push(selected ? theme.selectedRow(fitLine(row, innerW)) : row);
				} else {
					const { meta, counts, triage } = it.entry;
					const gate =
						meta.gateConclusion === "success"
							? theme.success("✓")
							: meta.gateConclusion === "failure"
								? theme.dangerBold("✖")
								: theme.muted("·");
					const scopeTag = meta.scope === "committed" ? "" : ` [${meta.scope === "working-tree" ? "WIP" : "uncomm"}]`;
					const range = `${meta.baseRef}..${meta.headRef}${scopeTag}`;
					const tally =
						counts.actionableTotal === 0
							? theme.success("0 issues")
							: `${theme.success(`${counts.kept}✓`)} ${theme.muted(`${counts.dropped}×`)} ${theme.dim(`${counts.undecided}·`)}`;
					const exported = triage.exportedPath ? theme.honey(" ↗") : "";
					const left = `${cursor}${gate} ${confidenceMeter(meta.confidenceBand, theme)}  ${theme.text(range)}${exported}`;
					const right = `${tally}  ${theme.dim(`${meta.source} · ${relativeTime(meta.createdAt)}`)}`;
					const row = splitRow(left, right, innerW);
					lines.push(selected ? theme.selectedRow(fitLine(row, innerW)) : row);
				}
			}
		}

		return renderCard({
			title: theme.honeyBold(`Recent Reviews (${items.length})`),
			rightTitle: this.#focusZone === "list" ? theme.dim("[Enter] open  [d] delete") : theme.dim("[↓] browse"),
			lines,
			width,
			focused: this.#focusZone === "list",
			theme,
		});
	}

	#renderFooter(width: number): string {
		const theme = this.#cb.getTheme();
		return renderKeyBar(
			[
				{ key: "Enter", label: this.#focusZone === "launch" ? "start review" : "open" },
				{ key: "m", label: "mode" },
				{ key: "b", label: "base" },
				{ key: "O", label: "options" },
				{ key: "o", label: "repo" },
				{ key: "s", label: "setup" },
				{ key: "?", label: "help" },
				{ key: "q", label: "quit" },
			],
			width,
			theme,
		);
	}
}
