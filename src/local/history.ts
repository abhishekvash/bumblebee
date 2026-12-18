/**
 * Race-free per-review local history & triage persistence under `config.paths.localHistory`.
 * Uses one file triplet per review (`<id>.meta.json`, `<id>.report.json`, `<id>.triage.json`) and one file per
 * recent repo under `repos/<repoKey>.json` — zero monolithic shared index files, so concurrent TUI and `--agent`
 * processes never clobber each other's updates.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isRecord } from "../core/errors.ts";
import type { LedgerEntry } from "../core/ledger.ts";
import {
	initialTriageState,
	type PriorReviewRef,
	type TriageCounts,
	type TriageState,
	triageCounts,
} from "./triage.ts";
import type { LocalHistorySource, LocalReport, LocalReviewScope } from "./types.ts";

const MAX_REVIEWS_PER_REPO = 30;
const SUPPORTED_SCHEMA_VERSION = 1;

export type ReviewHistoryMeta = {
	id: string;
	schemaVersion: number;
	createdAt: number;
	repoId: string;
	repoPath: string;
	repoName: string;
	branch: string;
	headRef: string;
	headSha: string;
	baseRef: string;
	baseSha: string;
	scope: LocalReviewScope;
	source: LocalHistorySource;
	files: number;
	gateConclusion: LocalReport["gate"]["conclusion"];
	confidenceBand: number;
	aiStatus: string;
};

export type ReviewHistoryEntry = {
	meta: ReviewHistoryMeta;
	triage: TriageState;
	counts: TriageCounts;
};

export type SavedReview = {
	id: string;
	meta: ReviewHistoryMeta;
	report: LocalReport;
	triage: TriageState;
};

/**
 * Internal incremental-resume baseline stored alongside `<id>.report.json` as `<id>.checkpoint.json`, keeping
 * server persistence types (`LedgerEntry`) out of the public `LocalReport` DTO and `--format json` output.
 */
export type LocalReviewCheckpoint = {
	ledger: Record<string, LedgerEntry>;
	unreadPaths?: string[];
	parentHeadSha?: string;
	settingsDigest: string;
	policySha: string;
};

export type RecentRepo = {
	repoId: string;
	repoPath: string;
	repoName: string;
	lastOpenedAt: number;
};

const safeKey = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");

function writeAtomic(file: string, data: unknown): void {
	const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
	renameSync(tmp, file);
}

function readJson(file: string): unknown {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

function makeReviewId(headSha: string, now = Date.now()): string {
	return `${now}-${headSha.slice(0, 7)}-${randomBytes(2).toString("hex")}`;
}

function parseMeta(raw: unknown): ReviewHistoryMeta | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.id !== "string" || typeof raw.createdAt !== "number" || typeof raw.repoId !== "string")
		return undefined;
	const schemaVersion = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1;
	if (schemaVersion > SUPPORTED_SCHEMA_VERSION) return undefined;
	const repoPath = typeof raw.repoPath === "string" ? raw.repoPath : "";
	const headRef = typeof raw.headRef === "string" ? raw.headRef : "HEAD";
	return {
		id: raw.id,
		schemaVersion,
		createdAt: raw.createdAt,
		repoId: raw.repoId,
		repoPath,
		repoName: typeof raw.repoName === "string" ? raw.repoName : basename(repoPath) || raw.repoId,
		branch: typeof raw.branch === "string" && raw.branch ? raw.branch : headRef,
		headRef,
		headSha: typeof raw.headSha === "string" ? raw.headSha : "",
		baseRef: typeof raw.baseRef === "string" ? raw.baseRef : "main",
		baseSha: typeof raw.baseSha === "string" ? raw.baseSha : "",
		scope:
			raw.scope === "working-tree" || raw.scope === "uncommitted-only" || raw.scope === "committed"
				? raw.scope
				: "committed",
		source: raw.source === "tui" || raw.source === "agent" || raw.source === "cli" ? raw.source : "cli",
		files: typeof raw.files === "number" ? raw.files : 0,
		gateConclusion:
			raw.gateConclusion === "success" || raw.gateConclusion === "failure" || raw.gateConclusion === "neutral"
				? raw.gateConclusion
				: "neutral",
		confidenceBand: typeof raw.confidenceBand === "number" ? raw.confidenceBand : 3,
		aiStatus: typeof raw.aiStatus === "string" ? raw.aiStatus : "unknown",
	};
}

function parseTriage(raw: unknown): TriageState | undefined {
	if (!isRecord(raw) || raw.version !== 1) return undefined;
	const decisions: Record<string, "keep" | "drop"> = {};
	if (isRecord(raw.decisions)) {
		for (const [k, v] of Object.entries(raw.decisions)) {
			if (v === "keep" || v === "drop") decisions[k] = v;
		}
	}
	const notes: Record<string, string> = {};
	if (isRecord(raw.notes)) {
		for (const [k, v] of Object.entries(raw.notes)) {
			if (typeof v === "string" && v.trim()) notes[k] = v;
		}
	}
	return {
		version: 1,
		updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
		decisions,
		notes,
		includeDesign: raw.includeDesign === true,
		...(typeof raw.exportedPath === "string" && raw.exportedPath ? { exportedPath: raw.exportedPath } : {}),
	};
}

export function touchRecentRepo(historyDir: string, repoId: string, repoPath: string, now = Date.now()): void {
	const dir = join(historyDir, "repos");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const rec: RecentRepo = {
		repoId,
		repoPath,
		repoName: basename(repoPath) || repoId,
		lastOpenedAt: now,
	};
	writeAtomic(join(dir, `${safeKey(repoId)}.json`), rec);
}

export function listRecentRepos(historyDir: string): RecentRepo[] {
	const dir = join(historyDir, "repos");
	if (!existsSync(dir)) return [];
	const out: RecentRepo[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const raw = readJson(join(dir, name));
		if (
			isRecord(raw) &&
			typeof raw.repoId === "string" &&
			typeof raw.repoPath === "string" &&
			typeof raw.lastOpenedAt === "number"
		) {
			out.push({
				repoId: raw.repoId,
				repoPath: raw.repoPath,
				repoName: typeof raw.repoName === "string" ? raw.repoName : basename(raw.repoPath) || raw.repoId,
				lastOpenedAt: raw.lastOpenedAt,
			});
		}
	}
	return out.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

const REVIEW_FILE_EXTS = [".meta.json", ".report.json", ".triage.json", ".checkpoint.json"] as const;

/** Persist a completed `LocalReport` + initial `TriageState` (and optional incremental checkpoint), pruning beyond 30 reviews per repo. */
export function saveReviewReport(
	historyDir: string,
	report: LocalReport,
	opts: {
		repoPath: string;
		scope: LocalReviewScope;
		source: LocalHistorySource;
		now?: number;
		checkpoint?: LocalReviewCheckpoint;
	},
): SavedReview {
	const now = opts.now ?? Date.now();
	const repoDir = join(historyDir, safeKey(report.repo));
	mkdirSync(repoDir, { recursive: true, mode: 0o700 });

	const id = makeReviewId(report.head.sha || "0000000", now);
	const meta: ReviewHistoryMeta = {
		id,
		schemaVersion: SUPPORTED_SCHEMA_VERSION,
		createdAt: now,
		repoId: report.repo,
		repoPath: opts.repoPath,
		repoName: basename(opts.repoPath) || report.repo,
		branch: report.branch ?? report.head.ref,
		headRef: report.head.ref,
		headSha: report.head.sha,
		baseRef: report.base.ref,
		baseSha: report.base.sha,
		scope: opts.scope,
		source: opts.source,
		files: report.files,
		gateConclusion: report.gate.conclusion,
		confidenceBand: report.confidence.band,
		aiStatus: report.ai.status,
	};
	const triage = initialTriageState(report, now);
	const stamped: LocalReport = { ...report, schemaVersion: SUPPORTED_SCHEMA_VERSION };

	writeAtomic(join(repoDir, `${id}.report.json`), stamped);
	writeAtomic(join(repoDir, `${id}.triage.json`), triage);
	if (opts.checkpoint) writeAtomic(join(repoDir, `${id}.checkpoint.json`), opts.checkpoint);
	writeAtomic(join(repoDir, `${id}.meta.json`), meta);
	touchRecentRepo(historyDir, report.repo, opts.repoPath, now);
	pruneRepoHistory(repoDir, MAX_REVIEWS_PER_REPO);

	return { id, meta, report: stamped, triage };
}

/** True when the user recorded explicit drop decisions or guidance notes (used by `--agent` memory). */
export function hasTriageOverrides(triage: TriageState): boolean {
	return Object.keys(triage.notes).length > 0 || Object.values(triage.decisions).includes("drop");
}

/** True when the user has interacted with a saved review's triage state (used to protect active TUI sessions). */
export function isUserTriaged(meta: ReviewHistoryMeta, triage: TriageState): boolean {
	return (
		triage.updatedAt > meta.createdAt ||
		Boolean(triage.exportedPath) ||
		triage.includeDesign ||
		hasTriageOverrides(triage)
	);
}

function pruneRepoHistory(repoDir: string, keep: number): void {
	const entries: {
		id: string;
		branch: string;
		createdAt: number;
		triageUpdatedAt: number;
		triaged: boolean;
		hasOverrides: boolean;
	}[] = [];
	for (const name of readdirSync(repoDir)) {
		if (!name.endsWith(".meta.json")) continue;
		const parsed = parseMeta(readJson(join(repoDir, name)));
		if (!parsed) continue;
		const triage = parseTriage(readJson(join(repoDir, `${parsed.id}.triage.json`)));
		const triaged = triage ? isUserTriaged(parsed, triage) : false;
		const hasOverrides = triage ? hasTriageOverrides(triage) : false;
		entries.push({
			id: parsed.id,
			branch: parsed.branch,
			createdAt: parsed.createdAt,
			triageUpdatedAt: triage?.updatedAt ?? 0,
			triaged,
			hasOverrides,
		});
	}
	if (entries.length <= keep) return;
	entries.sort((a, b) => b.createdAt - a.createdAt);
	// Never prune the most recently edited triaged review (or latest drops/notes review) per branch,
	// ranked by `triageUpdatedAt`, so an older review open in the TUI isn't deleted by a concurrent `--agent` loop.
	const protectedIds = new Set<string>();
	const byTriageRecency = [...entries].sort(
		(a, b) => b.triageUpdatedAt - a.triageUpdatedAt || b.createdAt - a.createdAt,
	);
	const protectedTriagedBranches = new Set<string>();
	const protectedOverrideBranches = new Set<string>();
	for (const e of byTriageRecency) {
		if (e.triaged && !protectedTriagedBranches.has(e.branch)) {
			protectedTriagedBranches.add(e.branch);
			protectedIds.add(e.id);
		}
		if (e.hasOverrides && !protectedOverrideBranches.has(e.branch)) {
			protectedOverrideBranches.add(e.branch);
			protectedIds.add(e.id);
		}
	}
	for (const stale of entries.slice(keep)) {
		if (protectedIds.has(stale.id)) continue;
		for (const ext of REVIEW_FILE_EXTS) {
			rmSync(join(repoDir, `${stale.id}${ext}`), { force: true });
		}
	}
}

export function listRepoReviews(historyDir: string, repoId: string): ReviewHistoryEntry[] {
	const repoDir = join(historyDir, safeKey(repoId));
	if (!existsSync(repoDir)) return [];
	const entries: ReviewHistoryEntry[] = [];
	for (const name of readdirSync(repoDir)) {
		if (!name.endsWith(".meta.json")) continue;
		const meta = parseMeta(readJson(join(repoDir, name)));
		if (!meta) continue;
		const report = readJson(join(repoDir, `${meta.id}.report.json`)) as LocalReport | undefined;
		if (!report || !isRecord(report)) continue;
		const triage = parseTriage(readJson(join(repoDir, `${meta.id}.triage.json`))) ?? initialTriageState(report);
		entries.push({ meta, triage, counts: triageCounts(report, triage) });
	}
	return entries.sort((a, b) => b.meta.createdAt - a.meta.createdAt);
}

/**
 * The base the latest saved review of `branch` was compared with, so returning to a stacked branch keeps its base.
 * Uncommitted-only reviews are skipped: they compare against HEAD.
 */
export function lastBaseFor(historyDir: string, repoId: string, branch: string): string | undefined {
	const repoDir = join(historyDir, safeKey(repoId));
	if (!existsSync(repoDir)) return undefined;
	let best: ReviewHistoryMeta | undefined;
	for (const name of readdirSync(repoDir)) {
		if (!name.endsWith(".meta.json")) continue;
		const meta = parseMeta(readJson(join(repoDir, name)));
		if (!meta || meta.branch !== branch || meta.scope === "uncommitted-only" || meta.baseRef === "HEAD") continue;
		if (!best || meta.createdAt > best.createdAt) best = meta;
	}
	return best?.baseRef;
}

export function loadReview(historyDir: string, repoId: string, id: string): SavedReview | undefined {
	const repoDir = join(historyDir, safeKey(repoId));
	const meta = parseMeta(readJson(join(repoDir, `${id}.meta.json`)));
	if (!meta) return undefined;
	const report = readJson(join(repoDir, `${id}.report.json`)) as LocalReport | undefined;
	if (!report || !isRecord(report)) return undefined;
	const triage = parseTriage(readJson(join(repoDir, `${id}.triage.json`))) ?? initialTriageState(report);
	return { id, meta, report, triage };
}

export function saveTriageState(historyDir: string, repoId: string, id: string, triage: TriageState): void {
	const repoDir = join(historyDir, safeKey(repoId));
	if (!existsSync(join(repoDir, `${id}.meta.json`))) {
		throw new Error(`Review ${id} no longer exists in local history`);
	}
	writeAtomic(join(repoDir, `${id}.triage.json`), triage);
}

export function loadReviewCheckpoint(
	historyDir: string,
	repoId: string,
	id: string,
): LocalReviewCheckpoint | undefined {
	const raw = readJson(join(historyDir, safeKey(repoId), `${id}.checkpoint.json`));
	if (!isRecord(raw) || !isRecord(raw.ledger)) return undefined;
	if (typeof raw.settingsDigest !== "string" || typeof raw.policySha !== "string") return undefined;
	const unreadPaths = Array.isArray(raw.unreadPaths)
		? raw.unreadPaths.filter((p): p is string => typeof p === "string")
		: undefined;
	return {
		ledger: raw.ledger as Record<string, LedgerEntry>,
		...(unreadPaths && unreadPaths.length > 0 ? { unreadPaths } : {}),
		...(typeof raw.parentHeadSha === "string" && raw.parentHeadSha ? { parentHeadSha: raw.parentHeadSha } : {}),
		settingsDigest: raw.settingsDigest,
		policySha: raw.policySha,
	};
}

export function deleteReview(historyDir: string, repoId: string, id: string): void {
	const repoDir = join(historyDir, safeKey(repoId));
	for (const ext of REVIEW_FILE_EXTS) {
		rmSync(join(repoDir, `${id}${ext}`), { force: true });
	}
}

/** True when `branch` names an actual branch (excludes detached/generic `HEAD`, `WIP`, and empty labels). */
export function isRealBranch(branch: string | undefined): branch is string {
	return Boolean(branch) && branch !== "HEAD" && branch !== "WIP";
}

/** Pick the most recently user-triaged entry (ranked by `triage.updatedAt`, then `meta.createdAt`). */
export function latestTriagedEntry(entries: readonly ReviewHistoryEntry[]): ReviewHistoryEntry | undefined {
	return [...entries]
		.filter((e) => isUserTriaged(e.meta, e.triage))
		.sort((a, b) => b.triage.updatedAt - a.triage.updatedAt || b.meta.createdAt - a.meta.createdAt)[0];
}

/**
 * Find the most recent saved review for the same repo & real branch (for cross-iteration `--agent` memory).
 * Detached-HEAD / generic labels (`HEAD`, `WIP`, empty) never cross-match unrelated reviews.
 * When `preferTriaged` is true, returns the most recently updated review with user triage interaction (`isUserTriaged`).
 */
export function findLatestReviewForBranch(
	historyDir: string,
	repoId: string,
	branch: string,
	excludeId?: string,
	opts: { preferTriaged?: boolean; beforeCreatedAt?: number } = {},
): SavedReview | undefined {
	if (!isRealBranch(branch)) return undefined;
	const list = listRepoReviews(historyDir, repoId).filter(
		(e) =>
			e.meta.id !== excludeId &&
			e.meta.branch === branch &&
			(opts.beforeCreatedAt === undefined || e.meta.createdAt < opts.beforeCreatedAt),
	);
	if (list.length === 0) return undefined;
	if (opts.preferTriaged) {
		const triaged = latestTriagedEntry(list);
		if (triaged) return loadReview(historyDir, repoId, triaged.meta.id);
	}
	const first = list[0];
	return first ? loadReview(historyDir, repoId, first.meta.id) : undefined;
}

/**
 * Resolve both the immediately previous review (`prior`) and the most recently triaged review (`priorTriage`) for a
 * real branch in a single history scan, loading the matching report at most once when both point to the same review.
 * Detached / generic branch labels (`HEAD`, `WIP`, empty) return `{}`.
 */
export function findPriorReviewsForBranch(
	historyDir: string,
	repoId: string,
	branch: string | undefined,
	opts: { excludeId?: string; beforeCreatedAt?: number; includeTriaged?: boolean } = {},
): { prior?: PriorReviewRef; priorTriage?: PriorReviewRef; hasNewer?: boolean } {
	if (!isRealBranch(branch)) return {};
	const branchEntries = listRepoReviews(historyDir, repoId).filter((e) => e.meta.branch === branch);
	const before = opts.beforeCreatedAt;
	const hasNewer =
		before !== undefined ? branchEntries.some((e) => e.meta.id !== opts.excludeId && e.meta.createdAt > before) : false;
	const list = branchEntries.filter(
		(e) => e.meta.id !== opts.excludeId && (before === undefined || e.meta.createdAt < before),
	);
	if (list.length === 0) return hasNewer ? { hasNewer } : {};
	const latestEntry = list[0];
	const triagedEntry = opts.includeTriaged !== false ? latestTriagedEntry(list) : undefined;
	const prior = latestEntry
		? { report: loadReview(historyDir, repoId, latestEntry.meta.id)?.report, triage: latestEntry.triage }
		: undefined;
	const resolvedPrior = prior?.report ? { report: prior.report, triage: prior.triage } : undefined;
	let resolvedTriaged: PriorReviewRef | undefined;
	if (triagedEntry && triagedEntry.meta.id !== latestEntry?.meta.id) {
		const loaded = loadReview(historyDir, repoId, triagedEntry.meta.id);
		if (loaded) resolvedTriaged = { report: loaded.report, triage: loaded.triage };
	}
	return {
		...(resolvedPrior ? { prior: resolvedPrior } : {}),
		...(resolvedTriaged ? { priorTriage: resolvedTriaged } : {}),
		...(hasNewer ? { hasNewer } : {}),
	};
}
