/**
 * Top-level Bumblebee TUI controller built on `TuiAltScreen`.
 * Owns terminal lifecycle (`stop({ preserveScreen: true })`), app-lifetime `setLogWriter` sink,
 * signal cleanup (`SIGINT`/`SIGTERM`/`SIGHUP`/uncaught), non-blocking dark/light theme adaptation,
 * minimum viewport guard (`60x16`), screen transitions (`home <-> live <-> triage`), and modal flows.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type Component, isKeyRelease, matchesKey, type Terminal, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { type Config, hostTuiEnv, type HostTuiEnv, loadLocalConfig } from "../config/env.ts";
import { errorMessage } from "../core/errors.ts";
import { defaultExportPath, exportFixSpec, type FixSpecItem, renderFixSpec } from "../local/fix-spec.ts";
import {
	deleteReview,
	findPriorReviewsForBranch,
	isUserTriaged,
	lastBaseFor,
	listRecentRepos,
	listRepoReviews,
	loadReview,
	type ReviewHistoryEntry,
	saveTriageState,
	touchRecentRepo,
} from "../local/history.ts";
import { type LocalStatusReport, localStatus, refreshLocalOsvDb } from "../local/preflight.ts";
import { humanLog } from "../local/progress-view.ts";
import {
	type BaseCandidate,
	checkLiveFileDrift,
	inspectLocalRepo,
	isNamedRef,
	listBaseCandidates,
	listLocalRefs,
	previewRange,
	type RepoInspection,
} from "../local/repo.ts";
import { reviewLocal } from "../local/review.ts";
import { discardPendingRun, listPendingRuns, type PendingRunInfo } from "../local/run.ts";
import { carryPriorTriage, initialTriageState, type TriagedFinding, type TriageState } from "../local/triage.ts";
import type { LocalReport } from "../local/types.ts";
import { setLogWriter } from "../log.ts";
import { copyToClipboard, openInEditor } from "./clipboard.ts";
import { showConfirmOverlay, showFuzzyPickerOverlay, showInfoOverlay, showTextPromptOverlay } from "./overlays.ts";
import {
	type BeeTheme,
	createTheme,
	fitLine,
	initialScheme,
	relativeTime,
	renderCard,
	safeInline,
	schemeFromBackground,
} from "./theme.ts";
import { HomeView, type LaunchConfig } from "./views/home.ts";
import { LiveView } from "./views/live.ts";
import { TriageView } from "./views/triage.ts";

export type ScreenName = "home" | "live" | "triage";

export type BumblebeeAppOptions = {
	repo?: string;
	config?: Config;
	env?: HostTuiEnv;
	/** Test/embed hook: skip live process signal trapping & initial async git/status IO when false. */
	headless?: boolean;
};

export class BumblebeeTuiApp {
	readonly tui: TuiAltScreen;
	readonly terminal: Terminal;
	readonly home: HomeView;
	readonly live: LiveView;
	readonly triage: TriageView;

	readonly #config: Config;
	readonly #env: HostTuiEnv;
	readonly #headless: boolean;

	#theme: BeeTheme;
	#screen: ScreenName = "home";
	#repo: RepoInspection = { kind: "not-git", path: "." };
	#status: LocalStatusReport | undefined;
	#osvRefreshing = false;
	#activeReviewId: string | undefined;
	#activeReport: LocalReport | undefined;
	#activeAbort: AbortController | undefined;
	#activeReviewPromise: Promise<void> | undefined;
	#restoreLogWriter: (() => void) | undefined;
	#unsubColorScheme: (() => void) | undefined;
	#unsubInput: (() => void) | undefined;
	#resolveDone: (() => void) | undefined;
	#stopped = false;
	#editorInFlight = false;
	#onProcessSignal: (() => void) | undefined;
	readonly #ignoreSigint = () => {};
	#ctrlCAt = 0;
	#loadSeq = 0;

	constructor(terminal: Terminal, opts: BumblebeeAppOptions = {}) {
		this.terminal = terminal;
		this.#config = opts.config ?? loadLocalConfig();
		this.#env = opts.env ?? hostTuiEnv();
		this.#headless = opts.headless ?? false;
		this.#theme = createTheme(initialScheme(this.#env), { noColor: this.#env.noColor });

		this.tui = new TuiAltScreen(terminal, false, undefined, {
			mouse: true,
			wheelScrollLines: "auto",
			copySelection: async (text) => copyToClipboard(text, this.#env, this.terminal),
		});

		this.home = new HomeView({
			getTheme: () => this.#theme,
			requestRender: () => this.tui.requestRender(),
			onStartReview: (cfg) => this.#startReview(cfg),
			onOpenHistory: (entry) => this.#openHistoryEntry(entry),
			onDeleteHistory: (entry) => this.#confirmDeleteHistory(entry),
			onDismissPending: (pending) => this.#dismissPending(pending),
			onPickRepo: () => this.#openRepoPicker(),
			onPickBase: (cur, purpose) => void this.#openBasePicker(cur, purpose),
			onRangeChanged: (range) => {
				if (!range || this.#repo.kind !== "repo") return;
				void previewRange(this.#repo.realTop, range.base, range.head).then((p) => {
					if (!this.#stopped) this.home.setRangePreview(range.key, p);
				});
			},
			onPickHead: (cur) => void this.#openRefPicker("Head ref", cur, (ref) => this.home.setHeadOverride(ref)),
			onOpenSetup: () => this.#openSetupOverlay(),
			onViewUntracked: (paths) => this.#openUntrackedOverlay(paths),
			onShowHelp: () => this.#openHelpOverlay(),
			onQuit: () => this.stop(),
		});

		this.live = new LiveView({
			getTheme: () => this.#theme,
			requestRender: () => this.tui.requestRender(),
			onCancelRequest: () => this.#cancelActiveReview(),
			onShowHelp: () => this.#openHelpOverlay(),
		});

		this.triage = new TriageView({
			getTheme: () => this.#theme,
			requestRender: () => this.tui.requestRender(),
			onSaveTriage: (t) => this.#persistTriage(t),
			onEditNote: (f, cur, onSaved) => this.#openNoteOverlay(f.title, cur, onSaved),
			onSearchPrompt: (cur, onApply) => this.#openSearchOverlay(cur, onApply),
			onExport: (o) => this.#openExportOverlay(o),
			onOpenEditor: (f) => void this.#openFindingInEditor(f),
			onOpenSetup: () => this.#openSetupOverlay(),
			onBackHome: () => this.#goHome(),
			onShowHelp: () => this.#openHelpOverlay(),
			onQuit: () => this.stop(),
		});

		const tooSmall: Component = {
			render: (w) => {
				const t = this.#theme;
				return renderCard({
					title: t.honeyBold("⬢ bumblebee"),
					lines: [
						fitLine(t.warning("Terminal too small (need at least 60×16)."), Math.max(10, w - 4)),
						fitLine(t.muted("Resize your pane or press [q] to quit."), Math.max(10, w - 4)),
					],
					width: w,
					theme: t,
				});
			},
			invalidate: () => {},
		};

		const root = new VStack([
			{ component: tooSmall, basis: 0, grow: 1, visible: (vp) => vp.width < 60 || vp.height < 16 },
			{
				component: this.home.root,
				basis: 0,
				grow: 1,
				visible: (vp) => vp.width >= 60 && vp.height >= 16 && this.#screen === "home",
			},
			{
				component: this.live.root,
				basis: 0,
				grow: 1,
				visible: (vp) => vp.width >= 60 && vp.height >= 16 && this.#screen === "live",
			},
			{
				component: this.triage.root,
				basis: 0,
				grow: 1,
				visible: (vp) => vp.width >= 60 && vp.height >= 16 && this.#screen === "triage",
			},
		]);
		this.tui.setLayoutRoot(root);
	}

	get screen(): ScreenName {
		return this.#screen;
	}

	get theme(): BeeTheme {
		return this.#theme;
	}

	/** Public helper for tests/callers to switch screens directly. */
	showScreen(screen: ScreenName): void {
		this.#screen = screen;
		this.tui.requestRender(true);
	}

	/** Mount `TuiAltScreen`, wire log routing & signals, and resolve when the user quits. */
	async start(initialRepoPath = "."): Promise<void> {
		this.#stopped = false;
		// Install app-lifetime log sink BEFORE tui.start() so zero raw bytes ever hit the alt screen
		this.#restoreLogWriter = setLogWriter((line) => {
			const clean = humanLog(line);
			if (this.#screen === "live") this.live.onLogLine(clean);
		});

		this.#unsubInput = this.tui.addInputListener((data) => {
			if (isKeyRelease(data)) return undefined;
			if (matchesKey(data, "ctrl+c")) {
				this.#handleCtrlC();
				return { consume: true };
			}
			// Never intercept single-letter shortcuts while an overlay or text input owns focus
			if (this.tui.hasOverlay()) return undefined;
			if (this.terminal.columns < 60 || this.terminal.rows < 16) {
				if (matchesKey(data, "q")) this.stop();
				return { consume: true };
			}
			const handled =
				this.#screen === "home"
					? this.home.handleInput(data)
					: this.#screen === "live"
						? this.live.handleInput(data)
						: this.triage.handleInput(data);
			return handled ? { consume: true } : undefined;
		});

		const onProcessSignal = () => {
			this.#activeAbort?.abort();
			this.stop();
		};
		this.#onProcessSignal = onProcessSignal;
		const onFatal = (err: unknown) => {
			this.stop();
			process.stderr.write(`bumblebee TUI error: ${errorMessage(err)}\n`);
			process.exitCode = 1;
		};

		if (!this.#headless) {
			process.once("SIGINT", onProcessSignal);
			process.once("SIGTERM", onProcessSignal);
			process.once("SIGHUP", onProcessSignal);
			process.once("uncaughtException", onFatal);
			process.once("unhandledRejection", onFatal);
		}

		this.tui.start();

		if (!this.#headless && !this.#env.themeOverride) {
			this.tui.setTerminalColorSchemeNotifications(true);
			this.#unsubColorScheme = this.tui.onTerminalColorSchemeChange((scheme) => {
				if (scheme === "dark" || scheme === "light") this.#applyScheme(scheme);
			});
			void this.tui
				.queryTerminalColors({
					timeoutMs: 120,
					onLateReply: (colors) => {
						if (colors.background) this.#applyScheme(schemeFromBackground(colors.background));
					},
				})
				.then((colors) => {
					if (colors.background) this.#applyScheme(schemeFromBackground(colors.background));
				})
				.catch(() => undefined);
		}

		if (!this.#headless) {
			void this.#loadRepo(initialRepoPath);
			void this.#refreshStatus();
		}

		this.tui.requestRender(true);
		await new Promise<void>((resolveP) => {
			this.#resolveDone = resolveP;
		});

		if (!this.#headless) {
			process.removeListener("SIGINT", onProcessSignal);
			process.removeListener("SIGINT", this.#ignoreSigint);
			process.removeListener("SIGTERM", onProcessSignal);
			process.removeListener("SIGHUP", onProcessSignal);
			process.removeListener("uncaughtException", onFatal);
			process.removeListener("unhandledRejection", onFatal);
		}
		this.#onProcessSignal = undefined;
	}

	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.live.stopTicker();
		this.#activeAbort?.abort();
		this.#unsubColorScheme?.();
		this.#unsubColorScheme = undefined;
		this.#unsubInput?.();
		this.#unsubInput = undefined;
		this.tui.stop({ preserveScreen: true });
		this.#restoreLogWriter?.();
		this.#restoreLogWriter = undefined;
		this.#resolveDone?.();
		this.#resolveDone = undefined;
	}

	#applyScheme(scheme: "dark" | "light"): void {
		if (this.#theme.scheme === scheme) return;
		this.#theme = createTheme(scheme, { noColor: this.#env.noColor });
		this.tui.invalidate();
		this.tui.requestRender(true);
	}

	#handleCtrlC(): void {
		if (this.#screen === "live" && this.#activeAbort) {
			const now = Date.now();
			if (now - this.#ctrlCAt < 1500) {
				this.stop();
				return;
			}
			this.#ctrlCAt = now;
			this.#cancelActiveReview();
			return;
		}
		this.stop();
	}

	async #loadRepo(targetPath: string, opts: { preserveOverrides?: boolean } = {}): Promise<void> {
		const seq = ++this.#loadSeq;
		const abs = resolve(targetPath);
		try {
			const info = await inspectLocalRepo(abs);
			if (this.#stopped || seq !== this.#loadSeq) return;
			this.#repo = info;
			this.home.setRepo(info, opts);
			if (info.kind === "repo") {
				touchRecentRepo(this.#config.paths.localHistory, info.repoId, info.realTop);
				this.#refreshHistory();
				if (!opts.preserveOverrides) await this.#restoreLastBase(info, seq);
			} else {
				this.home.setHistory([], []);
			}
		} catch (e: unknown) {
			if (this.#stopped || seq !== this.#loadSeq) return;
			this.tui.flash(`Could not inspect repository: ${errorMessage(e)}`, 4000);
		}
	}

	/** Come back to a branch on the base its last review used (a stacked branch keeps its parent), if it still resolves. */
	async #restoreLastBase(info: Extract<RepoInspection, { kind: "repo" }>, seq: number): Promise<void> {
		const last = lastBaseFor(this.#config.paths.localHistory, info.repoId, info.branch);
		if (!last || last === info.baseRef) return;
		// A sha or `HEAD~2` meant one commit back then; only a branch or tag still means the same thing
		const [named, p] = await Promise.all([isNamedRef(info.realTop, last), previewRange(info.realTop, last)]);
		if (this.#stopped || seq !== this.#loadSeq || !named || p.kind !== "ok") return;
		this.home.setBaseOverride(last, "last used");
	}

	#refreshHistory(): void {
		if (this.#repo.kind !== "repo") return;
		const history = listRepoReviews(this.#config.paths.localHistory, this.#repo.repoId);
		const pending = listPendingRuns(this.#config.paths.localRuns, this.#repo.realTop);
		this.home.setHistory(history, pending);
	}

	async #refreshStatus(): Promise<void> {
		try {
			const st = await localStatus(this.#config);
			if (this.#stopped) return;
			this.#status = st;
			this.home.setStatus(st);
		} catch {
			/* ignore transient readiness check error */
		}
	}

	#goHome(): void {
		this.#screen = "home";
		if (this.#repo.kind === "repo") void this.#loadRepo(this.#repo.realTop, { preserveOverrides: true });
		this.tui.requestRender(true);
	}

	#loadIntoTriage(
		report: LocalReport,
		opts: { savedId?: string; triage?: TriageState; createdAt?: number; seedOverrides: boolean },
	): { carriedDrops: number; carriedNotes: number } {
		const baseTriage = opts.triage ?? initialTriageState(report);
		const { prior, priorTriage, hasNewer } = findPriorReviewsForBranch(
			this.#config.paths.localHistory,
			report.repo,
			report.branch,
			{
				...(opts.savedId ? { excludeId: opts.savedId } : {}),
				...(opts.createdAt !== undefined ? { beforeCreatedAt: opts.createdAt } : {}),
				includeTriaged: opts.seedOverrides,
			},
		);
		// Never auto-seed when viewing an older history entry, and never stamp/persist auto-seeded overrides until the
		// user explicitly edits or exports (so opening a review cannot outrank a newer triaged review's `updatedAt`).
		const applyOverrides = opts.seedOverrides && !hasNewer;
		const carried = carryPriorTriage(report, baseTriage, {
			applyOverrides,
			...(prior ? { prior } : {}),
			...(priorTriage ? { priorTriage } : {}),
		});
		this.#activeReviewId = opts.savedId;
		this.#activeReport = report;
		this.triage.load(report, carried.triage, carried.statuses);
		return { carriedDrops: carried.carriedDrops, carriedNotes: carried.carriedNotes };
	}

	#openHistoryEntry(entry: ReviewHistoryEntry): void {
		const loaded = loadReview(this.#config.paths.localHistory, entry.meta.repoId, entry.meta.id);
		if (!loaded) {
			this.tui.flash("Could not read saved review entry.");
			return;
		}
		this.#loadIntoTriage(loaded.report, {
			savedId: loaded.id,
			triage: loaded.triage,
			createdAt: loaded.meta.createdAt,
			seedOverrides: !isUserTriaged(loaded.meta, loaded.triage),
		});
		this.#screen = "triage";
		this.tui.requestRender(true);
	}

	#confirmDeleteHistory(entry: ReviewHistoryEntry): void {
		showConfirmOverlay(this.tui, () => this.#theme, {
			title: "Delete Saved Review",
			message: `Remove saved review ${safeInline(entry.meta.baseRef)}..${safeInline(entry.meta.headRef)} (${safeInline(entry.meta.id)}) from local history?`,
			confirmLabel: "delete",
			onConfirm: () => {
				try {
					deleteReview(this.#config.paths.localHistory, entry.meta.repoId, entry.meta.id);
					this.#refreshHistory();
					this.tui.flash("Deleted saved review.");
				} catch (e: unknown) {
					this.tui.flash(`Could not delete saved review: ${errorMessage(e)}`, 4000);
				}
			},
		});
	}

	#dismissPending(pending: PendingRunInfo): void {
		if (pending.activePid) {
			this.tui.flash(`Review is currently running in process ${pending.activePid}.`);
			return;
		}
		try {
			if (discardPendingRun(this.#config.paths.localRuns, pending.key)) {
				this.#refreshHistory();
				this.tui.flash("Dismissed pending checkpoint.");
			}
		} catch (e: unknown) {
			this.tui.flash(`Could not dismiss checkpoint: ${errorMessage(e)}`, 4000);
		}
	}

	#startReview(cfg: LaunchConfig): void {
		if (this.#activeReviewPromise) return;
		const abort = new AbortController();
		this.#activeAbort = abort;
		this.#screen = "live";
		this.live.reset({
			title: `${cfg.base ?? "base"}..${cfg.scope === "committed" ? (cfg.head ?? "HEAD") : "WIP"}`,
			ai: cfg.ai,
		});
		this.tui.requestRender(true);

		const runP = (async () => {
			try {
				const out = await reviewLocal({
					repo: cfg.repoPath,
					...(cfg.base ? { base: cfg.base } : {}),
					...(cfg.head ? { head: cfg.head } : {}),
					scope: cfg.scope,
					includeUntracked: cfg.includeUntracked,
					ai: cfg.ai,
					design: cfg.design,
					force: cfg.force,
					...(cfg.full ? { full: true } : {}),
					wait: cfg.wait,
					historySource: "tui",
					signal: abort.signal,
					onProgress: (line) => this.live.onProgress(line),
					onScanProgress: (ev) => this.live.onScanProgress(ev),
					onSnapshot: (snap) => this.live.onSnapshot(snap),
				});
				if (this.#stopped) return;
				this.live.stopTicker();

				switch (out.kind) {
					case "done": {
						const loaded =
							out.savedId && this.#repo.kind === "repo"
								? loadReview(this.#config.paths.localHistory, out.report.repo, out.savedId)
								: undefined;
						const carried = this.#loadIntoTriage(out.report, {
							...(out.savedId ? { savedId: out.savedId } : {}),
							...(loaded?.triage ? { triage: loaded.triage } : {}),
							seedOverrides: true,
						});
						this.#screen = "triage";
						this.tui.requestRender(true);
						const carryBits = [
							carried.carriedDrops ? `${carried.carriedDrops} drop${carried.carriedDrops === 1 ? "" : "s"}` : "",
							carried.carriedNotes ? `${carried.carriedNotes} note${carried.carriedNotes === 1 ? "" : "s"}` : "",
						].filter(Boolean);
						const carrySuffix = carryBits.length ? ` · carried ${carryBits.join(", ")}` : "";
						this.tui.flash(
							out.report.files === 0
								? "No changed files to review."
								: !out.savedId
									? `Review complete (${out.report.confidence.band}/5)${carrySuffix} — not saved to history; triage edits won't persist.`
									: `Review complete (${out.report.confidence.band}/5)${carrySuffix}.`,
							!out.savedId && out.report.files > 0 ? 5000 : 2500,
						);
						return;
					}
					case "cancelled":
						this.#goHome();
						this.tui.flash("Review cancelled — finished stages saved for resume.");
						return;
					case "blocked":
						this.#goHome();
						this.tui.flash(out.problems[0]?.what ?? "Setup error blocked review (press [s]).", 5000);
						return;
					case "unavailable":
						this.#goHome();
						this.tui.flash(`${out.note} (progress saved for resume).`, 5000);
						return;
					case "running":
						this.#goHome();
						this.tui.flash(`Already running in process ${out.pid}.`, 4000);
						return;
					case "disabled":
						this.#goHome();
						this.tui.flash("Bumblebee is disabled by base .bumblebee/config.yml (`enabled: false`).", 4000);
						return;
					case "failed":
						this.#goHome();
						this.tui.flash(`Review failed: ${out.message}`, 5000);
						return;
				}
			} catch (e: unknown) {
				if (this.#stopped) return;
				this.live.stopTicker();
				this.#goHome();
				this.tui.flash(`Review failed: ${errorMessage(e)}`, 5000);
			} finally {
				this.#activeAbort = undefined;
				this.#activeReviewPromise = undefined;
				this.home.setBusyStopping(false);
				if (!this.#stopped && this.#screen === "home") this.#refreshHistory();
			}
		})();

		this.#activeReviewPromise = runP;
	}

	#cancelActiveReview(): void {
		if (!this.#activeAbort) return;
		this.home.setBusyStopping(true);
		this.live.onProgress("cancelling and saving checkpoints…");
		this.#activeAbort.abort();
	}

	#persistTriage(triage: TriageState): void {
		if (!this.#activeReport || !this.#activeReviewId) return;
		try {
			saveTriageState(this.#config.paths.localHistory, this.#activeReport.repo, this.#activeReviewId, triage);
		} catch (e: unknown) {
			this.tui.flash(`Could not save triage state: ${errorMessage(e)}`, 4000);
		}
	}

	#openNoteOverlay(findingTitle: string, currentNote: string, onSaved: (text: string) => void): void {
		showTextPromptOverlay(this.tui, () => this.#theme, {
			title: "User Guidance Note",
			subtitle: `For: ${safeInline(findingTitle)} (leave blank to clear)`,
			initialValue: currentNote,
			placeholder: "e.g. Fix this in the caller instead of adding a null check here",
			submitLabel: "save note",
			onSubmit: (v) => {
				onSaved(v);
				this.tui.flash(v.trim() ? "Saved guidance note." : "Cleared note.");
			},
		});
	}

	#openSearchOverlay(currentQuery: string, onApply: (q: string) => void): void {
		showTextPromptOverlay(this.tui, () => this.#theme, {
			title: "Search Findings",
			subtitle: "Fuzzy filter by title, file path, severity, or source (empty clears filter)",
			initialValue: currentQuery,
			placeholder: "e.g. auth.ts high",
			submitLabel: "apply",
			onSubmit: (v) => onApply(v),
		});
	}

	#openExportOverlay(opts: {
		report: LocalReport;
		items: FixSpecItem[];
		includeDesign: boolean;
		triage: TriageState;
	}): void {
		if (opts.items.length === 0 && !opts.includeDesign) {
			this.tui.flash("Mark at least one finding with [y] (or include Design Review) before exporting.");
			return;
		}
		const markdown = renderFixSpec({
			report: opts.report,
			items: opts.items,
			includeDesign: opts.includeDesign,
			mode: "triage",
		});
		const suggestedPath =
			opts.triage.exportedPath ?? defaultExportPath(this.#config.paths.exports, opts.report, "triage");
		showTextPromptOverlay(this.tui, () => this.#theme, {
			title: "Export Agent Fix-Spec Markdown",
			subtitle: `${opts.items.length} kept finding(s)${opts.includeDesign ? " + Design Review" : ""}. Saves file & copies path to clipboard.`,
			initialValue: suggestedPath,
			submitLabel: "save & copy path",
			secondaryKey: {
				key: "Alt+c",
				match: "alt+c",
				label: "copy full markdown",
				onTrigger: () => {
					void copyToClipboard(markdown, this.#env, this.terminal).then((ok) => {
						this.tui.flash(ok ? "Copied full fix-spec Markdown to clipboard!" : "Clipboard unavailable.");
					});
				},
			},
			onSubmit: (rawPath) => {
				const target = rawPath.trim() || suggestedPath;
				try {
					const res = exportFixSpec({
						path: target,
						markdown,
						...(this.#activeReviewId
							? {
									historyDir: this.#config.paths.localHistory,
									repoId: opts.report.repo,
									reviewId: this.#activeReviewId,
									triage: opts.triage,
								}
							: {}),
					});
					if (res.triage) this.triage.updateTriage(res.triage);
					void copyToClipboard(res.path, this.#env, this.terminal).then((copied) => {
						this.tui.flash(copied ? `Saved & copied path: ${res.path}` : `Saved fix-spec: ${res.path}`, 4500);
					});
				} catch (e: unknown) {
					this.tui.flash(`Export failed: ${errorMessage(e)}`, 5000);
				}
			},
		});
	}

	async #openFindingInEditor(finding: TriagedFinding): Promise<void> {
		if (this.#editorInFlight || this.#stopped) return;
		const repoTop = this.#activeReport?.repoPath ?? (this.#repo.kind === "repo" ? this.#repo.realTop : undefined);
		if (!repoTop) {
			this.tui.flash("Repository path unknown for this review.");
			return;
		}
		this.#editorInFlight = true;
		try {
			const drift = await checkLiveFileDrift(repoTop, finding);
			if (this.#stopped) return;
			if (drift === "deleted") {
				this.tui.flash(`File no longer exists on disk: ${safeInline(finding.path)}`);
				return;
			}
			const res = await openInEditor({
				tui: this.tui,
				terminal: this.terminal,
				repoTop,
				relPath: finding.path,
				line: finding.line,
				env: this.#env,
				shouldResume: () => !this.#stopped,
				onSuspend: () => {
					if (!this.#headless && this.#onProcessSignal) {
						process.removeListener("SIGINT", this.#onProcessSignal);
						process.on("SIGINT", this.#ignoreSigint);
					}
				},
				onResume: () => {
					if (!this.#headless && this.#onProcessSignal) {
						process.removeListener("SIGINT", this.#ignoreSigint);
						if (!this.#stopped) process.once("SIGINT", this.#onProcessSignal);
					}
				},
			});
			if (this.#stopped) return;
			const driftNote = drift === "modified" ? " (note: file changed on disk since review)" : "";
			this.tui.flash(`${safeInline(res.message)}${driftNote}`, 3500);
		} finally {
			this.#editorInFlight = false;
		}
	}

	#openRepoPicker(): void {
		const recent = listRecentRepos(this.#config.paths.localHistory);
		const items = recent.map((r) => ({
			value: r.repoPath,
			label: r.repoName,
			description: r.repoPath,
		}));
		showFuzzyPickerOverlay(this.tui, () => this.#theme, {
			title: "Open Repository",
			subtitle: "Pick a recent repo or type any directory path and press Enter",
			items,
			placeholder: "/path/to/repo",
			allowCustom: true,
			onSelect: (chosen) => {
				const abs = resolve(chosen);
				if (!existsSync(abs)) {
					this.tui.flash(`Directory does not exist: ${abs}`);
					return;
				}
				this.#screen = "home";
				void this.#loadRepo(abs);
			},
		});
	}

	async #openBasePicker(current: string | undefined, purpose: "base" | "policy"): Promise<void> {
		if (this.#repo.kind !== "repo") return;
		const repo = this.#repo;
		const lastUsed = lastBaseFor(this.#config.paths.localHistory, repo.repoId, repo.branch);
		const candidates = await listBaseCandidates(repo.realTop, lastUsed);
		if (this.#stopped || this.#repo !== repo) return;
		showFuzzyPickerOverlay(this.tui, () => this.#theme, {
			title: purpose === "policy" ? "Policy Base" : `Review ${repo.branch} against…`,
			subtitle:
				purpose === "policy"
					? "Where .bumblebee/ policy is read from (changes are vs HEAD)"
					: "Suggested first · type any branch, tag or sha",
			items: candidates.map((c) => ({
				value: c.ref,
				label: c.ref,
				description: describeCandidate(c, purpose),
			})),
			allowCustom: true,
			...(current ? { selectedValue: current } : {}),
			onSelect: (ref) => {
				void previewRange(repo.realTop, ref).then((p) => {
					if (this.#stopped || this.#repo !== repo) return;
					if (p.kind === "bad-ref") this.tui.flash(`${ref} isn't a commit in this repo`, 4000);
					else this.home.setBaseOverride(ref);
				});
			},
		});
	}

	async #openRefPicker(title: string, current: string | undefined, onChoose: (ref: string) => void): Promise<void> {
		if (this.#repo.kind !== "repo") return;
		const refs = await listLocalRefs(this.#repo.realTop);
		if (this.#stopped) return;
		const items = refs.map((ref) => ({
			value: ref,
			label: ref,
			...(ref === current ? { description: "current" } : {}),
		}));
		showFuzzyPickerOverlay(this.tui, () => this.#theme, {
			title,
			subtitle: "Select a branch/ref or type any git commit expression",
			items,
			allowCustom: true,
			onSelect: (ref) => onChoose(ref),
		});
	}

	#openUntrackedOverlay(paths: readonly string[]): void {
		showInfoOverlay(this.tui, () => this.#theme, {
			title: `Untracked Files (${paths.length})`,
			renderBody: (w, t) => {
				const shown = paths.slice(0, 20).map((p) => fitLine(`  · ${t.text(safeInline(p))}`, w));
				if (paths.length > 20) shown.push(fitLine(t.dim(`  … +${paths.length - 20} more`), w));
				shown.push(
					"",
					fitLine(
						t.muted("Note: binary, >2 MB, nested repos, and secret-named files (.env, *.pem, *.key) are auto-skipped."),
						w,
					),
				);
				return shown;
			},
		});
	}

	#openSetupOverlay(): void {
		showInfoOverlay(this.tui, () => this.#theme, {
			title: "Bumblebee Setup & Health",
			actions: [
				{
					key: "o",
					match: "o",
					label: this.#osvRefreshing ? "refreshing…" : "refresh OSV DB",
					onTrigger: () => {
						if (this.#osvRefreshing) return;
						this.#osvRefreshing = true;
						this.tui.requestRender();
						void refreshLocalOsvDb(this.#config)
							.then(async (res) => {
								this.#osvRefreshing = false;
								await this.#refreshStatus();
								this.tui.flash(res.ok ? "OSV database refreshed!" : `OSV refresh failed: ${res.detail}`, 4000);
							})
							.catch((e: unknown) => {
								this.#osvRefreshing = false;
								this.tui.flash(`OSV refresh failed: ${errorMessage(e)}`, 4000);
							});
					},
				},
			],
			renderBody: (w, t) => {
				if (!this.#status) return [fitLine(t.muted("Checking local setup…"), w)];
				const s = this.#status;
				const lines: string[] = [
					fitLine(`${t.muted("Install root:")} ${t.text(s.installRoot)}`, w),
					fitLine(`${t.muted("Harnesses:")}    ${t.text(s.harnessesConfig)}`, w),
					"",
					t.honeyBold("Harnesses"),
					...s.harnesses.map((h) =>
						fitLine(
							`  ${h.ready ? t.success("✓") : t.dangerBold("✖")} ${t.text(h.kind)} ${t.dim(`(pool: ${h.pool}, conc: ${h.concurrency})`)}${h.detail ? ` — ${t.warning(h.detail)}` : ""}`,
							w,
						),
					),
					"",
					t.honeyBold("Security Scanners & Data"),
					...s.scanners.map((sc) => fitLine(`  ${sc.found ? t.success("✓") : t.warning("▲")} ${sc.name}`, w)),
					fitLine(
						`  ${s.osvDb.ready && !s.osvDb.stale ? t.success("✓") : t.warning("▲")} OSV DB: ${this.#osvRefreshing ? t.honey("refreshing (~260 MB)…") : s.osvDb.ready ? `ready (${s.osvDb.ageHours}h old)` : "missing"}`,
						w,
					),
					fitLine(
						`  ${s.keys.gemini ? t.success("✓") : t.warning("▲")} GEMINI_API_KEY: ${s.keys.gemini ? "set" : "not set (Design Review runs without embeddings)"}`,
						w,
					),
				];
				if (s.problems.length > 0) {
					lines.push("", t.warning("Remediation"));
					for (const p of s.problems.slice(0, 6)) lines.push(fitLine(`  · ${p.fix}`, w));
				}
				return lines;
			},
		});
	}

	#openHelpOverlay(): void {
		showInfoOverlay(this.tui, () => this.#theme, {
			title: "Bumblebee Keybindings",
			renderBody: (w, t) => {
				const row = (k: string, desc: string) => fitLine(`  ${t.keycap(` ${k.padEnd(9)} `)}  ${t.text(desc)}`, w);
				return [
					t.honeyBold("Home"),
					row("Enter", "Start review (or open highlighted history item)"),
					row("m / O", "Cycle scope (WIP/uncommitted/committed) / toggle options"),
					row("b", "Pick the base to review against (suggests parent, upstream, last used)"),
					row("o / s / l", "Open another repo, Setup & OSV refresh, open latest review"),
					"",
					t.honeyBold("Triage Workspace"),
					row("↑/↓  j/k", "Navigate findings (Ctrl+d / Ctrl+u scroll detail)"),
					row("y / x", "Keep / Drop finding and auto-advance to next undecided"),
					row("Space / A", "Toggle in place / Keep all remaining undecided"),
					row("n / e", "Add user guidance note / Open file:line in $EDITOR"),
					row("f / /", "Cycle severity filter (Med+ / +Low / +All) / Fuzzy search"),
					row("1 / 2 / 3", "Switch tabs: Findings · Design Review · Scans & Setup"),
					row("w", "Export kept findings as agent fix-spec Markdown (Alt+c copies md)"),
					row("Backspace", "Return to Home"),
				];
			},
		});
	}
}

const ROLE_LABELS: Record<BaseCandidate["roles"][number], string> = {
	"last-used": "last used",
	upstream: "upstream",
	parent: "parent branch",
	default: "default",
};

/**
 * Picker hint for one base, most useful first since the column truncates: why it's suggested, how much a review
 * against it covers (not for a policy base, which doesn't change what's reviewed), how fresh it is.
 */
function describeCandidate(c: BaseCandidate, purpose: "base" | "policy"): string {
	const parts: string[] = [];
	if (c.roles.length) parts.push(`★ ${c.roles.map((r) => ROLE_LABELS[r]).join(", ")}`);
	if (purpose === "base") {
		if (c.ahead === 0) parts.push("contains HEAD, nothing to review");
		else if (c.ahead !== undefined) parts.push(`${c.ahead} commit${c.ahead === 1 ? "" : "s"}`);
		if (c.behind) parts.push(`${c.behind} behind`);
	}
	if (c.committedAt) parts.push(relativeTime(c.committedAt));
	return parts.join(" · ");
}

export function createBumblebeeApp(terminal: Terminal, opts: BumblebeeAppOptions = {}): BumblebeeTuiApp {
	return new BumblebeeTuiApp(terminal, opts);
}
