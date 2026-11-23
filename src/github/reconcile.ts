/**
 * Periodic GitHub reconciliation pass: repair durable slots/aborts, then resync every repo the App can see against
 * open PRs on GitHub so missed webhooks (pushes, reopens, drafts, base changes, closes) are caught up.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import type { AtlasStore } from "../atlas/store.ts";
import { errorMessage, serializeError } from "../core/errors.ts";
import { isPrKey, type PrKey, parsePrKey, prKey } from "../core/pr-key.ts";
import { redactSecrets } from "../core/redact.ts";
import { AtlasRegistryDoc, AtlasRepoDoc, CatalogDoc, INBOX_TTL_MS, PrStateDoc } from "../durable/docs.ts";
import { applyAborts, type Effect, type RouteSettings, repair, route, routeAtlas } from "../durable/router.ts";
import { log } from "../log.ts";
import type { GitHubApp } from "./app.ts";
import type { GitHubPort } from "./client.ts";
import { isBotUser, type PrSnapshot } from "./events.ts";

/**
 * One reconcile pass: repair, then resync every repo the App can see against open PRs on GitHub. A failure listing
 * one installation or repo is recorded and skipped (no close detection from a listing that failed); the rest go on.
 */
export async function reconcilePass(
	harness: Harness,
	app: GitHubApp,
	settings: RouteSettings,
	onEffect?: (e: Effect) => Promise<void>,
	opts?: { readonly atlasStore?: AtlasStore },
): Promise<{ synced: number; failed: string[] }> {
	await repair(harness, settings, ctx, INBOX_TTL_MS);
	let synced = 0;
	const failed: string[] = [];
	const [catalog, atlasRegistry] = await Promise.all([
		harness.snapshot(CatalogDoc, ctx),
		settings.atlasEnabled ? harness.snapshot(AtlasRegistryDoc, ctx) : Promise.resolve(undefined),
	]);
	// open catalogued PRs grouped by repo, once (the catalog keeps every PR ever seen)
	const openByRepo = new Map<string, PrKey[]>();
	for (const [key, c] of Object.entries(catalog?.prs ?? {})) {
		if (!c.open || !isPrKey(key)) continue;
		const repo = key.slice(0, key.indexOf("#"));
		openByRepo.set(repo, [...(openByRepo.get(repo) ?? []), key]);
	}
	const after = async (out: { abort: readonly TaskId[]; effects: Effect[] }) => {
		await applyAborts(harness, out.abort, ctx);
		for (const e of out.effects)
			await onEffect?.(e).catch((err: unknown) =>
				log.warn({ err: serializeError(err), effect: e.kind }, "effect failed"),
			);
	};
	const installations = await app.installations();
	for (const inst of installations) {
		const port: GitHubPort = app.installation(inst.id);
		const repos = await app.installationRepos(inst.id).catch((e: unknown) => {
			failed.push(`installation ${inst.id}: ${redactSecrets(errorMessage(e)).slice(0, 200)}`);
			return undefined;
		});
		if (!repos) continue;
		for (const r of repos) {
			// a webhook that lands after this point is newer than the listing: route() then skips the PR
			const listedAt = Date.now();
			const pulls = await port.listOpenPulls(r.owner, r.repo).catch((e: unknown) => {
				failed.push(`${r.owner}/${r.repo}: ${redactSecrets(errorMessage(e)).slice(0, 200)}`);
				return undefined;
			});
			if (!pulls) continue;
			const open = new Set<PrKey>();
			for (const p of pulls) {
				const key = prKey(r.owner, r.repo, p.number);
				open.add(key);
				try {
					const st = await harness.snapshot(PrStateDoc, key, ctx);
					const baseChanged = Boolean(st) && (st?.baseRef !== p.baseRef || st?.baseSha !== p.baseSha);
					const metaChanged = Boolean(st) && (st?.title !== p.title || st?.body !== p.body);
					if (st && st.headSha === p.headSha && !st.closed && st.draft === p.draft && !baseChanged && !metaChanged)
						continue;
					const snap: PrSnapshot = {
						installationId: inst.id,
						pr: key,
						owner: r.owner,
						repo: r.repo,
						number: p.number,
						headSha: p.headSha,
						baseSha: p.baseSha,
						baseRef: p.baseRef,
						author: p.author,
						authorIsBot: isBotUser({ login: p.author, type: p.authorType }),
						draft: p.draft,
						title: p.title,
						body: p.body,
					};
					// choose the action from the transition we missed
					const action = p.draft
						? "draft"
						: !st
							? "opened"
							: st.closed
								? "reopened"
								: st.draft
									? "ready"
									: baseChanged
										? "base_changed" // a full review: the base moved, whether or not the head did too
										: st.headSha !== p.headSha
											? "push"
											: "edited_meta";
					// the delivery id names the observed transition FROM the durable state revision we saw, so a later
					// repeat of the same target state (re-close, back to draft at the same sha) is not swallowed by the inbox
					const from = st ? `${st.epoch}.${st.generation}.${st.updatedAt}` : "new";
					const out = await route(
						harness,
						`reconcile:${key}:${from}:${action}:${p.headSha}:${p.baseSha}`,
						{ type: "pr", action, snap },
						settings,
						ctx,
						undefined,
						{ ifNotUpdatedSince: listedAt },
					);
					await after(out);
					if (!out.duplicate) synced++;
				} catch (e: unknown) {
					failed.push(`${key}: ${redactSecrets(errorMessage(e)).slice(0, 200)}`);
				}
			}
			// PRs we think are open but GitHub doesn't list → fetch and close
			for (const key of openByRepo.get(`${r.owner}/${r.repo}`) ?? []) {
				if (open.has(key)) continue;
				const { number } = parsePrKey(key);
				const fetchedAt = Date.now();
				const p = await port.pull(r.owner, r.repo, number).catch(() => undefined);
				if (p?.state !== "closed") continue;
				try {
					const st = await harness.snapshot(PrStateDoc, key, ctx);
					if (st?.closed) continue; // already closed here (a webhook got there first)
					const snap: PrSnapshot = {
						installationId: inst.id,
						pr: key,
						owner: r.owner,
						repo: r.repo,
						number,
						headSha: p.headSha,
						baseSha: p.baseSha,
						baseRef: p.baseRef,
						author: p.author,
						authorIsBot: false,
						draft: p.draft,
						title: p.title,
						body: p.body,
					};
					const out = await route(
						harness,
						`reconcile:${key}:${st ? `${st.epoch}.${st.generation}.${st.updatedAt}` : "new"}:closed`,
						{
							type: "closed",
							snap,
							merged: p.merged,
							...(p.mergeSha ? { mergeSha: p.mergeSha } : {}),
							...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
							...(p.cloneUrl ? { cloneUrl: p.cloneUrl } : {}),
						},
						settings,
						ctx,
						undefined,
						{ ifNotUpdatedSince: fetchedAt },
					);
					await after(out);
					if (!out.duplicate) synced++;
				} catch (e: unknown) {
					failed.push(`${key} (close): ${redactSecrets(errorMessage(e)).slice(0, 200)}`);
				}
			}
			if (settings.atlasEnabled && r.defaultBranch) {
				const fullName = `${r.owner}/${r.repo}`;
				const known = Boolean(atlasRegistry?.repos[fullName]) || (await opts?.atlasStore?.hasRepo(fullName));
				if (known) {
					const head = await port.defaultBranchHead?.(r.owner, r.repo, r.defaultBranch).catch(() => undefined);
					const repoDoc = await harness.snapshot(AtlasRepoDoc, fullName, ctx);
					if (head && head !== repoDoc?.lastProcessedSha && !repoDoc?.dirty && !repoDoc?.activeTaskId) {
						const out = await routeAtlas(
							harness,
							`reconcile-atlas:${fullName}:${head}`,
							{
								kind: "push_default",
								installationId: inst.id,
								repo: fullName,
								defaultBranch: r.defaultBranch,
								cloneUrl: r.cloneUrl ?? repoDoc?.cloneUrl ?? `https://github.com/${fullName}.git`,
							},
							settings,
							ctx,
						);
						if (out.queued) synced++;
					}
				}
			}
		}
	}
	if (failed.length) log.warn({ failed }, "reconcile pass partially failed");
	return { synced, failed };
}
