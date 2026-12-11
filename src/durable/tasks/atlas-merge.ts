/**
 * bb.atlas.merge: cursor-based default-branch update task (debounce → prepare → edit → finish).
 * Follows `AtlasRepoDoc.lastProcessedSha` across squash, merge-commit, rebase-merge, and direct pushes.
 * Exits immediately when `BB_ATLAS_ENABLED=false` or when repo `.bumblebee/config.yml` sets `atlas: false`.
 */
import { existsSync } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, defineTask, type Tx } from "@earendil-works/pi-durable";
import { type AtlasEditNote, type OverviewExcerpt, runAtlasEditor } from "../../atlas/editor.ts";
import { matchesAnyAtlasPath, toGlossaryRef } from "../../atlas/schema.ts";
import { RevisionConflictError } from "../../atlas/store.ts";
import { ATLAS_DEFAULTS } from "../../config/constants.ts";
import { loadBaseConfig, matchesAny } from "../../config/repo-config.ts";
import { errorMessage, isTransientNetworkError, serializeError, toError } from "../../core/errors.ts";
import { must } from "../../core/must.ts";
import { prKey } from "../../core/pr-key.ts";
import { redactSecrets } from "../../core/redact.ts";
import { commitMessages, git, isAncestor, prDiff } from "../../git/workspace.ts";
import { buildImportGraph, saveDefaultGraph } from "../../index/imports.ts";
import { RetryLater } from "../../models/admission.ts";
import { isSkippable } from "../../review/areas.ts";
import { fitDiff } from "../../review/diff-budget.ts";
import { formatRepoTree, listRepoPaths } from "../../review/repo-context.ts";
import { services } from "../../runtime.ts";
import { captureError, withTaskScope } from "../../sentry.ts";
import { AtlasRepoDoc, OverviewDoc, type PendingAtlasPr, SlotsDoc } from "../docs.ts";
import { type AtlasStartInput, kickAtlas } from "../slots.ts";
import { waitOut } from "../unavailable.ts";
import { type AnyRuntime, commitValue } from "../util.ts";

export type AtlasMergeInput = AtlasStartInput;
type Phase = "debounce" | "prepare" | "edit" | "finish";
type Checkpoint = { phase: Phase };

class AtlasSemaphore {
	#free = 1;
	readonly #waiters: (() => void)[] = [];
	async run<T>(fn: () => Promise<T>): Promise<T> {
		while (this.#free <= 0) await new Promise<void>((r) => this.#waiters.push(r));
		this.#free--;
		try {
			return await fn();
		} finally {
			this.#free++;
			this.#waiters.shift()?.();
		}
	}
}
const atlasSemaphore = new AtlasSemaphore();

type AtlasWork = {
	headSha: string | null;
	defaultBranch: string;
	diffFrom: string | null;
	changedPaths: string[];
	matchedSlugs: string[];
	baseRevisions: Record<string, number>;
	pendingPrs: PendingAtlasPr[];
	shouldEdit: boolean;
	editorFailed: boolean;
	diffText: string;
	commitsText: string;
	overviewsByPr: Record<number, OverviewExcerpt>;
	statusNote: string;
};

const EMPTY_ATLAS_WORK: AtlasWork = {
	headSha: null,
	defaultBranch: "",
	diffFrom: null,
	changedPaths: [],
	matchedSlugs: [],
	baseRevisions: {},
	pendingPrs: [],
	shouldEdit: false,
	editorFailed: false,
	diffText: "",
	commitsText: "",
	overviewsByPr: {},
	statusNote: "",
};

const AtlasWorkDoc = defineDocFamily<{ json: string }, null>({
	kind: "bb.atlasWork",
	version: 1,
	scope: "task",
	family: true,
	initial: () => ({ json: JSON.stringify(EMPTY_ATLAS_WORK) }),
	checkpointWhen: () => true,
});

export type ParsedNameStatus = {
	changedPaths: string[];
	renames: Record<string, string>;
	deleted: Set<string>;
};

/** Parse `git diff --name-status -z -M` output preserving renames and deletions. */
export function parseNameStatusZ(out: string): ParsedNameStatus {
	const parts = out.split("\0");
	const changedPaths: string[] = [];
	const renames: Record<string, string> = {};
	const deleted = new Set<string>();
	for (let i = 0; i < parts.length - 1;) {
		const status = parts[i++];
		if (!status) continue;
		if (status.startsWith("R") || status.startsWith("C")) {
			const oldPath = parts[i++] ?? "";
			const newPath = parts[i++] ?? "";
			if (status.startsWith("R") && oldPath && newPath) {
				renames[oldPath] = newPath;
			}
			if (newPath) changedPaths.push(newPath);
			continue;
		}
		const path = parts[i++] ?? "";
		if (!path) continue;
		if (status.startsWith("D")) deleted.add(path);
		changedPaths.push(path);
	}
	return { changedPaths: [...new Set(changedPaths)], renames, deleted };
}

/** Check whether a client-supplied verifiedSha is known/reachable/behind in a repo's bare mirror. */
export async function checkMirrorRepoSha(
	mirror: string,
	sha: string,
	opts: { readonly lastProcessedSha?: string | null; readonly defaultBranch?: string },
): Promise<{ known: boolean; reachable: boolean; behindCursor: boolean }> {
	if (!existsSync(mirror)) return { known: false, reachable: true, behindCursor: false };
	const objKnown = await git(mirror, ["cat-file", "-e", `${sha}^{commit}`]).then(
		() => true,
		() => false,
	);
	if (!objKnown) return { known: false, reachable: true, behindCursor: false };

	const cursor = opts.lastProcessedSha ?? undefined;
	const branchRef = opts.defaultBranch ? `refs/bb/atlas/${opts.defaultBranch}` : undefined;
	const hasBranch = branchRef
		? await git(mirror, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`]).then(
				() => true,
				() => false,
			)
		: false;
	if (!cursor && !hasBranch) return { known: false, reachable: true, behindCursor: false };

	const onBranch = hasBranch && branchRef ? await isAncestor(mirror, sha, branchRef).catch(() => false) : false;
	const atOrBeforeCursor = cursor ? await isAncestor(mirror, sha, cursor).catch(() => false) : false;
	const aheadOfCursor = cursor ? await isAncestor(mirror, cursor, sha).catch(() => false) : false;

	return {
		known: true,
		reachable: onBranch || atOrBeforeCursor || aheadOfCursor,
		behindCursor: Boolean(cursor && atOrBeforeCursor && sha !== cursor),
	};
}

const TEST_ONLY = /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$/i;
const worktreeNameFor = (taskId: unknown) => `atlas-${String(taskId)}`;

async function cleanupWorktree(repo: string, taskId: unknown): Promise<void> {
	const s = services();
	await s.workspace
		.remove({
			mirror: s.workspace.mirrorPath(repo),
			worktree: s.workspace.worktreePath(repo, worktreeNameFor(taskId)),
		})
		.catch(() => undefined);
}

async function releaseAtlasTask(
	runtime: AnyRuntime,
	repo: string,
	opts: {
		headSha?: string | null;
		drainedPrNumbers?: ReadonlySet<number>;
		terminalStatus: "completed" | "failed" | "aborted";
		result?: string;
		error?: string;
	},
	context: Context,
): Promise<void> {
	await runtime.commit(async (tx: Tx) => {
		const st = await tx.doc(AtlasRepoDoc, repo, {});
		if (opts.headSha) st.lastProcessedSha = opts.headSha;
		if (opts.drainedPrNumbers && opts.drainedPrNumbers.size > 0) {
			st.pendingPrs = st.pendingPrs.filter((p) => !opts.drainedPrNumbers?.has(p.pr));
		}
		if (st.activeTaskId === runtime.taskId) st.activeTaskId = null;
		await kickAtlas(tx, repo, st, services().settings, AtlasMergeTask);
		if (opts.terminalStatus === "completed") {
			return { status: "terminal", outcome: { status: "completed", result: opts.result ?? "done" } };
		}
		if (opts.terminalStatus === "aborted") {
			return { status: "terminal", outcome: { status: "aborted", reason: opts.result ?? "aborted" } };
		}
		return { status: "terminal", outcome: { status: "failed", error: { message: opts.error ?? "failed" } } };
	}, context);
}

async function loadWork(runtime: AnyRuntime, context: Context): Promise<AtlasWork> {
	const doc = await runtime.snapshot(AtlasWorkDoc, runtime.taskId, "w", context);
	if (!doc) return { ...EMPTY_ATLAS_WORK };
	try {
		return JSON.parse(doc.json) as AtlasWork;
	} catch (e: unknown) {
		throw new Error(`corrupt AtlasWorkDoc for task ${runtime.taskId}: ${errorMessage(e)}`);
	}
}

async function saveWork(
	runtime: AnyRuntime,
	context: Context,
	next: Phase,
	patch: (w: AtlasWork) => void,
): Promise<void> {
	await runtime.commit(async (tx: Tx) => {
		const d = await tx.doc(AtlasWorkDoc, runtime.taskId, "w", null);
		const w = JSON.parse(d.json) as AtlasWork;
		patch(w);
		d.json = JSON.stringify(w);
		return { status: "running", checkpoint: { phase: next } };
	}, context);
}

function guardedAtlas<P extends Phase>(
	phase: P,
	fn: (task: { input: AtlasMergeInput }, runtime: AnyRuntime, context: Context) => Promise<void>,
) {
	return (task: { input: AtlasMergeInput }, runtime: AnyRuntime, context: Context): Promise<void> =>
		withTaskScope(async () => {
			const s = services();
			if (!s.config.atlas.enabled) {
				await cleanupWorktree(task.input.repo, runtime.taskId);
				await releaseAtlasTask(
					runtime,
					task.input.repo,
					{ terminalStatus: "completed", result: "atlas disabled" },
					context,
				);
				return;
			}
			try {
				await fn(task, runtime, context);
			} catch (e: unknown) {
				if (runtime.signal.aborted) throw e;
				// background work nobody waits on: wait the model out
				if (e instanceof RetryLater)
					return waitOut(runtime, e, phase, { repo: task.input.repo, task: "atlas-merge" }, context);
				const msg = redactSecrets(errorMessage(e));
				s.log.error(
					{ repo: task.input.repo, phase, task: runtime.taskId, err: serializeError(e) },
					"atlas merge phase failed",
				);
				captureError(e, {
					component: "task.atlas-merge",
					level: isTransientNetworkError(e) ? "warning" : "error",
					tags: { repo: task.input.repo, phase },
					extra: { taskId: runtime.taskId },
					fingerprint: ["task.atlas-merge", phase, toError(e).name],
				});
				await cleanupWorktree(task.input.repo, runtime.taskId);
				await releaseAtlasTask(
					runtime,
					task.input.repo,
					{ terminalStatus: "failed", error: `${phase}: ${msg.slice(0, 500)}` },
					context,
				);
			}
		});
}

export const AtlasMergeTask = defineTask<AtlasMergeInput, Checkpoint, string>({
	name: "bb.atlas.merge",
	version: 1,
	initial: () => ({ phase: "debounce" }),
	phases: {
		debounce: guardedAtlas("debounce", async (task, runtime, context) => {
			const ms = task.input.forceRefresh ? 0 : services().config.atlas.debounceMs;
			if (ms > 0) {
				await runtime.sleepUntil(Date.now() + ms, { phase: "prepare" }, context);
				return;
			}
			await runtime.commit(() => ({ status: "running", checkpoint: { phase: "prepare" } }), context);
		}),

		prepare: guardedAtlas("prepare", async (task, runtime, context) => {
			const s = services();
			const repo = task.input.repo;
			const store = must(s.atlasStore, "atlasStore not initialized");

			// Read pendingPrs + forceRefresh and clear dirty/forceRefresh atomically so pushes/refreshes arriving after re-arm cleanly.
			const repoState = await commitValue(
				runtime,
				async (tx: Tx) => {
					const st = await tx.doc(AtlasRepoDoc, repo, {});
					const snap = {
						installationId: st.installationId,
						defaultBranch: st.defaultBranch,
						cloneUrl: st.cloneUrl,
						lastProcessedSha: st.lastProcessedSha,
						forceRefresh: st.forceRefresh,
						optedOut: st.optedOut,
						pendingPrs: st.pendingPrs.map((p) => ({ ...p })),
					};
					st.dirty = false;
					st.forceRefresh = false;
					return snap;
				},
				context,
			);

			const effectiveForceRefresh = task.input.forceRefresh || repoState.forceRefresh;
			const defaultBranch = repoState.defaultBranch || "main";
			const cloneUrl = repoState.cloneUrl || `https://github.com/${repo}.git`;
			const gh = repoState.installationId ? s.github(repoState.installationId) : undefined;
			const token = gh ? await gh.token().catch(() => undefined) : undefined;
			const mirror = await s.workspace.fetch(repo, cloneUrl, token, [
				`+refs/heads/${defaultBranch}:refs/bb/atlas/${defaultBranch}`,
			]);
			const headSha = (await git(mirror, ["rev-parse", "--verify", `refs/bb/atlas/${defaultBranch}^{commit}`])).trim();

			const base = await loadBaseConfig(mirror, headSha);
			const repoAllowed = base.config.enabled && base.config.ai && base.config.atlas;
			if (repoState.optedOut !== !repoAllowed) {
				await runtime.commit(async (tx: Tx) => {
					const st = await tx.doc(AtlasRepoDoc, repo, {});
					st.optedOut = !repoAllowed;
				}, context);
			}
			if (!repoAllowed) {
				await saveWork(runtime, context, "finish", (w) => {
					w.headSha = headSha;
					w.defaultBranch = defaultBranch;
					w.pendingPrs = repoState.pendingPrs;
					w.editorFailed = false;
					w.statusNote = "opted out";
				});
				return;
			}

			// Only drain PRs whose merge commit actually reached this fetched head; keep newer PRs pending.
			const includedPrs: PendingAtlasPr[] = [];
			for (const p of repoState.pendingPrs) {
				if (!p.mergeSha || (await isAncestor(mirror, p.mergeSha, headSha).catch(() => false))) {
					includedPrs.push(p);
				}
			}

			if (repoState.lastProcessedSha === headSha && !effectiveForceRefresh) {
				await saveWork(runtime, context, "finish", (w) => {
					w.headSha = headSha;
					w.defaultBranch = defaultBranch;
					w.pendingPrs = includedPrs;
					w.editorFailed = false;
					w.statusNote = "up to date";
				});
				return;
			}

			const graph = await buildImportGraph(mirror, headSha).catch(() => undefined);
			if (graph) await saveDefaultGraph(repo, graph, s.config.paths.atlas).catch(() => undefined);

			const features = await store.listFeatures();
			const hadCursor = Boolean(repoState.lastProcessedSha);
			let diffFrom = repoState.lastProcessedSha;
			let forcePush = false;
			if (!diffFrom) {
				// First time cursor runs: seed from oldest reachable verifiedSha across this repo's slices.
				const shas = [
					...new Set(features.map((f) => f.repos[repo]?.verifiedSha).filter((x): x is string => Boolean(x))),
				];
				const reachable: string[] = [];
				for (const sha of shas) {
					if (await isAncestor(mirror, sha, headSha).catch(() => false)) reachable.push(sha);
				}
				if (reachable.length > 0) {
					diffFrom = reachable[0] ?? null;
					for (const cand of reachable.slice(1)) {
						if (diffFrom && (await isAncestor(mirror, cand, diffFrom).catch(() => false))) diffFrom = cand;
					}
				}
			} else if (diffFrom !== headSha) {
				const isAnc = await isAncestor(mirror, diffFrom, headSha).catch(() => false);
				if (!isAnc) {
					forcePush = true;
					diffFrom = (await git(mirror, ["merge-base", diffFrom, headSha]).catch(() => "")).trim() || null;
				}
			}

			if (!hadCursor && !diffFrom && !effectiveForceRefresh) {
				await saveWork(runtime, context, "finish", (w) => {
					w.headSha = headSha;
					w.defaultBranch = defaultBranch;
					w.pendingPrs = includedPrs;
					w.editorFailed = false;
					w.statusNote = "cursor initialized";
				});
				return;
			}

			let editorDiff: ParsedNameStatus = { changedPaths: [], renames: {}, deleted: new Set() };
			if (diffFrom && diffFrom !== headSha) {
				const rawNs = await git(mirror, [
					"diff",
					"--no-ext-diff",
					"-z",
					"--name-status",
					"-M",
					`${diffFrom}..${headSha}`,
				]);
				editorDiff = parseNameStatusZ(rawNs);
			}

			// Avoid double-counting mechanical touches if an earlier editor attempt failed without advancing cursor.
			const lastMechSha = await store.getLastMechanicalSha(repo);
			const mechReuse =
				lastMechSha &&
				lastMechSha !== headSha &&
				!forcePush &&
				(await isAncestor(mirror, lastMechSha, headSha).catch(() => false))
					? lastMechSha
					: undefined;
			let mechDiff = editorDiff;
			if (lastMechSha === headSha) {
				mechDiff = { changedPaths: [], renames: {}, deleted: new Set() };
			} else if (mechReuse && mechReuse !== diffFrom) {
				const rawMechNs = await git(mirror, [
					"diff",
					"--no-ext-diff",
					"-z",
					"--name-status",
					"-M",
					`${mechReuse}..${headSha}`,
				]);
				mechDiff = parseNameStatusZ(rawMechNs);
			}

			const headTreeRaw = await git(mirror, ["ls-tree", "-r", "-z", "--name-only", headSha]).catch(() => "");
			const headFiles = headTreeRaw.split("\0").filter(Boolean);
			const rec = await store.recordRepoChanges(repo, {
				sha: headSha,
				renames: mechDiff.renames,
				deleted: mechDiff.deleted,
				changedPaths: mechDiff.changedPaths,
				staleAfterTouches: s.config.atlas.staleTouches,
				forceStale: forcePush,
				dirEmptyAtHead: (dir) => !headFiles.some((f) => f.startsWith(dir)),
			});

			const neighborFiles = new Set<string>();
			if (graph) {
				for (const p of editorDiff.changedPaths) {
					for (const dep of graph.imports[p] ?? []) neighborFiles.add(dep);
					for (const caller of graph.importedBy[p] ?? []) neighborFiles.add(caller);
				}
			}
			const updatedFeatures = await store.listFeatures();
			const matchedSlugs = new Set<string>();
			for (const f of updatedFeatures) {
				const slice = f.repos[repo];
				if (!slice) continue;
				const touchedByDiff =
					forcePush ||
					editorDiff.changedPaths.some((p) => matchesAnyAtlasPath(p, slice.paths)) ||
					[...editorDiff.deleted].some((p) => matchesAnyAtlasPath(p, slice.paths)) ||
					Object.keys(editorDiff.renames).some((p) => matchesAnyAtlasPath(p, slice.paths));
				const touchedByNeighbor = [...neighborFiles].some((nf) => matchesAnyAtlasPath(nf, slice.paths));
				if (touchedByDiff || touchedByNeighbor) matchedSlugs.add(f.slug);
			}
			if (effectiveForceRefresh && matchedSlugs.size === 0) {
				const repoFeatures = updatedFeatures.filter((f) => Object.hasOwn(f.repos, repo));
				const staleRepoFeatures = repoFeatures.filter((f) => f.repos[repo]?.stale);
				for (const f of staleRepoFeatures.length > 0 ? staleRepoFeatures : repoFeatures) {
					matchedSlugs.add(f.slug);
				}
			}

			const hasSeededRepo = updatedFeatures.some((f) => Object.hasOwn(f.repos, repo));
			const nonSkippable = editorDiff.changedPaths.filter(
				(p) => !isSkippable(p, (x) => matchesAny(x, base.config.exclude)) && !TEST_ONLY.test(p),
			);
			const onlyBots =
				includedPrs.length > 0 &&
				includedPrs.every((p) => p.authorIsBot) &&
				editorDiff.changedPaths.length > 0 &&
				matchedSlugs.size === 0;

			let shouldEdit = s.config.atlas.autoUpdate !== "off";
			if (shouldEdit && s.config.atlas.autoUpdate === "seeded") {
				shouldEdit = hasSeededRepo && matchedSlugs.size > 0;
			}
			if (shouldEdit && !effectiveForceRefresh && (nonSkippable.length === 0 || onlyBots)) {
				shouldEdit = false;
			}
			if (shouldEdit && !effectiveForceRefresh && (!diffFrom || diffFrom === headSha) && !forcePush) {
				shouldEdit = false;
			}

			if (!shouldEdit) {
				await saveWork(runtime, context, "finish", (w) => {
					w.headSha = headSha;
					w.defaultBranch = defaultBranch;
					w.diffFrom = diffFrom;
					w.changedPaths = editorDiff.changedPaths;
					w.matchedSlugs = [...matchedSlugs];
					w.pendingPrs = includedPrs;
					w.shouldEdit = false;
					w.editorFailed = false;
					w.statusNote = `mechanical(${rec.updated} updated)`;
				});
				return;
			}

			await s.workspace.checkout(repo, worktreeNameFor(runtime.taskId), headSha, "");
			const baseRevisions: Record<string, number> = {};
			for (const f of updatedFeatures) baseRevisions[f.slug] = f.revision;

			const [owner, repoShort] = repo.split("/");
			const overviewsByPr: Record<number, OverviewExcerpt> = {};
			if (owner && repoShort) {
				for (const pr of includedPrs) {
					const ovDoc = await runtime.snapshot(OverviewDoc, prKey(owner, repoShort, pr.pr), context);
					const ov = ovDoc?.overview;
					if (ov && ov.sha === pr.headSha) {
						overviewsByPr[pr.pr] = {
							tldr: ov.tldr,
							changeType: ov.changeType,
							...(ov.userFlow ? { userFlow: ov.userFlow } : {}),
							unitSummariesByPath: ovDoc.unitSummariesByPath,
						};
					}
				}
			}

			const rawDiff =
				diffFrom && diffFrom !== headSha
					? await prDiff(mirror, diffFrom, headSha, nonSkippable.length ? nonSkippable : editorDiff.changedPaths).catch(
							() => "",
						)
					: "";
			const commitsText =
				diffFrom && diffFrom !== headSha ? await commitMessages(mirror, diffFrom, headSha).catch(() => "") : "";

			await saveWork(runtime, context, "edit", (w) => {
				w.headSha = headSha;
				w.defaultBranch = defaultBranch;
				w.diffFrom = diffFrom;
				w.changedPaths = editorDiff.changedPaths;
				w.matchedSlugs = [...matchedSlugs];
				w.baseRevisions = baseRevisions;
				w.pendingPrs = includedPrs;
				w.shouldEdit = true;
				w.editorFailed = false;
				w.diffText = fitDiff(rawDiff, 80_000).text;
				w.commitsText = commitsText;
				w.overviewsByPr = overviewsByPr;
				w.statusNote = "ready for edit";
			});
		}),

		edit: guardedAtlas("edit", async (task, runtime, context) => {
			const s = services();
			const store = must(s.atlasStore, "atlasStore not initialized");
			const repo = task.input.repo;
			const w = await loadWork(runtime, context);
			if (!w.shouldEdit || !w.headSha) {
				await saveWork(runtime, context, "finish", () => undefined);
				return;
			}
			const headSha = w.headSha;

			// Yield politely if live PR reviews are waiting for model slots.
			const slots = await runtime.snapshot(SlotsDoc, context);
			if ((slots?.waiting.length ?? 0) > 0) {
				for (let n = 0; n < ATLAS_DEFAULTS.maxReviewDeferrals; n++) {
					const k = `defer:${n}`;
					if (await runtime.memo(k, context)) continue;
					await runtime.memo(k, true, context);
					await runtime.sleepUntil(Date.now() + 60_000, { phase: "edit" }, context);
					return;
				}
			}

			const allFeatures = await store.listFeatures();
			const matchedSet = new Set(w.matchedSlugs);
			const matchedFeatures = allFeatures.filter((f) => matchedSet.has(f.slug));
			const glossary = await store.getGlossary();
			const worktree = s.workspace.worktreePath(repo, worktreeNameFor(runtime.taskId));
			const mirror = s.workspace.mirrorPath(repo);
			const focusPaths = [...w.changedPaths, ...matchedFeatures.flatMap((f) => f.repos[repo]?.paths ?? [])];
			const repoPaths = await listRepoPaths(mirror, headSha);
			const repoTree = formatRepoTree(repoPaths, focusPaths, 8_000);
			const runEditor = s.atlasEditorRunner ?? runAtlasEditor;

			const outcome = await atlasSemaphore.run(() =>
				runEditor(
					runtime,
					{
						key: `atlas-${headSha.slice(0, 12)}`,
						repo,
						headSha,
						worktree,
						changedPaths: w.changedPaths,
						diffText: w.diffText,
						commitsText: w.commitsText,
						pendingPrs: w.pendingPrs,
						overviewsByPr: w.overviewsByPr,
						matchedFeatures,
						allFeatures,
						glossary,
						...(repoTree ? { repoTree } : {}),
					},
					context,
				),
			);

			if (outcome.status !== "done") {
				await saveWork(runtime, context, "finish", (wk) => {
					wk.editorFailed = true;
					wk.statusNote = `editor ${outcome.status}: ${outcome.detail}`;
				});
				return;
			}

			const applied = await applyEditorOutput(store, {
				repo,
				headSha,
				data: outcome.data,
				pendingPrs: w.pendingPrs,
				baseRevisions: w.baseRevisions,
			});

			await saveWork(runtime, context, "finish", (wk) => {
				wk.editorFailed = false;
				wk.statusNote = `edited ${applied.updatedFeatures} feature(s), verified ${applied.verifiedSlugs.length}`;
			});
		}),

		finish: guardedAtlas("finish", async (task, runtime, context) => {
			const w = await loadWork(runtime, context);
			await cleanupWorktree(task.input.repo, runtime.taskId);
			if (w.editorFailed) {
				await releaseAtlasTask(
					runtime,
					task.input.repo,
					{
						terminalStatus: "completed",
						result: w.statusNote || "editor unavailable; cursor preserved",
					},
					context,
				);
				return;
			}
			const drained = new Set(w.pendingPrs.map((p) => p.pr));
			await releaseAtlasTask(
				runtime,
				task.input.repo,
				{
					...(w.headSha ? { headSha: w.headSha } : {}),
					drainedPrNumbers: drained,
					terminalStatus: "completed",
					result: w.statusNote || "done",
				},
				context,
			);
		}),
	},
	abort: async (task, runtime, context) => {
		await cleanupWorktree(task.input.repo, runtime.taskId);
		await releaseAtlasTask(runtime, task.input.repo, { terminalStatus: "aborted", result: "aborted" }, context);
	},
});

export async function applyEditorOutput(
	store: NonNullable<ReturnType<typeof services>["atlasStore"]>,
	a: {
		repo: string;
		headSha: string;
		data: AtlasEditNote;
		pendingPrs: readonly PendingAtlasPr[];
		baseRevisions: Readonly<Record<string, number>>;
	},
): Promise<{ updatedFeatures: number; verifiedSlugs: string[] }> {
	const prByNum = new Map(a.pendingPrs.map((p) => [p.pr, p]));
	const fallbackPrs = a.pendingPrs.map((pr) => ({
		repo: a.repo,
		pr: pr.pr,
		sha: pr.mergeSha ?? a.headSha,
		title: pr.title,
		mergedAt: pr.mergedAt,
	}));
	const verifiedSlugs = new Set<string>();
	let updatedFeatures = 0;

	for (const u of a.data.featureUpdates) {
		const existing = await store.getFeature(u.slug);
		if (!existing) {
			await store.addSuggestions([
				{
					repo: a.repo,
					suggestedSlug: u.slug,
					title: u.title ?? u.slug,
					summary: u.summary ?? `Suggested feature from ${a.repo}@${a.headSha.slice(0, 7)}`,
					paths: u.repoPaths,
					reason: "Proposed by Atlas editor; queued instead of auto-creating page in Phase 1.",
					sha: a.headSha,
				},
			]);
			continue;
		}
		const prsForUpdate = (u.sourcePrNumbers ?? [])
			.map((n) => prByNum.get(n))
			.filter((p): p is PendingAtlasPr => p !== undefined)
			.map((p) => ({
				repo: a.repo,
				pr: p.pr,
				sha: p.mergeSha ?? a.headSha,
				title: p.title,
				mergedAt: p.mergedAt,
			}));
		const slicePayload = {
			paths: u.repoPaths,
			...(u.repoSymbols ? { symbols: u.repoSymbols } : {}),
			...(u.repoNotes !== undefined ? { notes: u.repoNotes } : {}),
		};
		const sourcePrsPayload = prsForUpdate.length ? prsForUpdate : fallbackPrs;
		const baseRev = a.baseRevisions[u.slug];
		try {
			await store.upsertFeature(
				{
					slug: u.slug,
					...(u.title ? { title: u.title } : {}),
					...(u.summary ? { summary: u.summary } : {}),
					...(u.body !== undefined ? { body: u.body } : {}),
					repos: { [a.repo]: slicePayload },
					sourcePRs: sourcePrsPayload,
				},
				{
					source: "editor",
					actor: "bumblebee-atlas-editor",
					restrictRepo: a.repo,
					...(baseRev !== undefined ? { expectedRevision: baseRev } : {}),
				},
			);
		} catch (e: unknown) {
			if (!(e instanceof RevisionConflictError)) throw e;
			// Concurrent edit touched this feature while editor ran: keep slice changes without overwriting prose.
			await store.upsertFeature(
				{
					slug: u.slug,
					repos: { [a.repo]: slicePayload },
					sourcePRs: sourcePrsPayload,
				},
				{
					source: "editor",
					actor: "bumblebee-atlas-editor",
					restrictRepo: a.repo,
				},
			);
		}
		verifiedSlugs.add(u.slug);
		updatedFeatures++;
	}

	for (const slug of a.data.verifiedSlugs) {
		const f = await store.getFeature(slug);
		if (f?.repos[a.repo]) verifiedSlugs.add(slug);
	}

	if (a.data.glossaryUpdates.length > 0) {
		const upserts = a.data.glossaryUpdates
			.filter((g) => g.action === "upsert" && g.meaning)
			.map((g) => ({
				term: g.term,
				aliases: g.aliases ?? [],
				meaning: g.meaning ?? "",
				features: g.features ?? [],
				refs: (g.refs ?? []).map(toGlossaryRef),
				pinned: false,
			}));
		const deletes = a.data.glossaryUpdates.filter((g) => g.action === "delete").map((g) => g.term);
		await store.upsertGlossary(upserts, {
			source: "editor",
			actor: "bumblebee-atlas-editor",
			deleteTerms: deletes,
		});
	}

	if (a.data.suggestions.length > 0) {
		await store.addSuggestions(
			a.data.suggestions.map((s) => ({
				repo: a.repo,
				suggestedSlug: s.suggestedSlug,
				title: s.title,
				summary: s.summary,
				paths: s.paths,
				reason: s.reason,
				sha: a.headSha,
			})),
		);
	}

	if (verifiedSlugs.size > 0) {
		await store.markVerified([...verifiedSlugs], a.repo, a.headSha, fallbackPrs);
	}
	return { updatedFeatures, verifiedSlugs: [...verifiedSlugs] };
}
