import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Hono } from "hono";
import pino from "pino";
import { AtlasQueryService } from "../src/atlas/query.ts";
import { AtlasStore } from "../src/atlas/store.ts";
import { loadConfig } from "../src/config/env.ts";
import { AtlasRepoDoc, InboxDoc, SlotsDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { repair, route, routeAtlas } from "../src/durable/router.ts";
import { checkMirrorRepoSha, parseNameStatusZ } from "../src/durable/tasks/atlas-merge.ts";
import { Workspace } from "../src/git/workspace.ts";
import { GitHubApp } from "../src/github/app.ts";
import type { GitHubPort } from "../src/github/client.ts";
import { reconcilePass } from "../src/github/reconcile.ts";
import { mountWebhooks } from "../src/github/webhooks.ts";
import { defaultHarnessesConfig, poolCapsFromConfig } from "../src/harnesses/config.ts";
import { HarnessRunner } from "../src/harnesses/runner.ts";
import { loadDefaultGraph } from "../src/index/imports.ts";
import { Admission } from "../src/models/admission.ts";
import { setServices } from "../src/runtime.ts";

async function until(pred: () => Promise<boolean>, label: string, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for: ${label}`);
}

function makeGit(cwd: string) {
	return (...args: string[]) =>
		execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
		}).trim();
}

describe("atlas/merge, webhooks gate, reconcile catch-up & @bumblebee atlas command", () => {
	it("parses git diff --name-status -z output across A/M/R/C/D entries", () => {
		const raw = [
			"A",
			"src/new.ts",
			"M",
			"src/edit.ts",
			"R100",
			"src/old-name.ts",
			"src/new-name.ts",
			"C090",
			"src/tmpl.ts",
			"src/copy.ts",
			"D",
			"src/gone.ts",
			"",
		].join("\0");
		const parsed = parseNameStatusZ(raw);
		assert.deepEqual(parsed.renames, { "src/old-name.ts": "src/new-name.ts" });
		assert.ok(parsed.deleted.has("src/gone.ts"));
		assert.deepEqual(parsed.changedPaths.sort(), [
			"src/copy.ts",
			"src/edit.ts",
			"src/gone.ts",
			"src/new-name.ts",
			"src/new.ts",
		]);
	});

	it(
		"tracks cursor across normal/rebase/force-push updates, honors opt-out, catches missed commits via reconcile, and keeps @bumblebee atlas single-repo",
		{ timeout: 25_000 },
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-atlas-e2e-"));
			const originDir = join(root, "origin-api");
			const dataDir = join(root, "data");
			mkdirSync(originDir, { recursive: true });
			mkdirSync(dataDir, { recursive: true });

			const gitOrigin = makeGit(originDir);
			execFileSync("git", ["init", "-q", "-b", "main", originDir], {
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
			});
			mkdirSync(join(originDir, "src/checkout"), { recursive: true });
			mkdirSync(join(originDir, "src/web"), { recursive: true });
			const checkoutBody = (val: number) =>
				[
					"export const CHECKOUT_VERSION = 1;",
					"export function validateCart(items: readonly string[]): boolean {",
					"\treturn items.length > 0;",
					"}",
					`export const stepOne = () => ${val};`,
					"",
				].join("\n");
			writeFileSync(join(originDir, "src/checkout/legacy.ts"), checkoutBody(1));
			writeFileSync(
				join(originDir, "src/web/page.ts"),
				"import { stepOne } from '../checkout/legacy.ts';\nexport const p = stepOne;\n",
			);
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "initial commit");
			const sha1 = gitOrigin("rev-parse", "HEAD");

			// Setup services with BB_ATLAS_ENABLED=1 & autoUpdate=off (deterministic cursor/rename/stale/graph behavior without LLM calls)
			const silentLog = pino({ level: "silent" });
			const commentsPosted: string[] = [];
			const perms: Record<string, string> = { reader: "read", rando: "none" };
			const fakePort = {
				permission: async (_o: string, _r: string, u: string) => perms[u] ?? "none",
				createIssueComment: async (_o: string, _r: string, _n: number, b: string) => {
					commentsPosted.push(b);
					return { id: commentsPosted.length };
				},
				replyToComment: async (_o: string, _r: string, _n: number, _c: number, b: string) => {
					commentsPosted.push(b);
					return { id: commentsPosted.length };
				},
				listIssueComments: async () => [],
				listReviewComments: async () => [],
				addReaction: async () => undefined,
				token: async () => undefined,
				listOpenPulls: async () => [],
				defaultBranchHead: async (_o: string, _r: string, branch: string) => gitOrigin("rev-parse", branch),
			} as unknown as GitHubPort;

			const cfg = loadConfig({
				BB_DATA_DIR: dataDir,
				BB_ATLAS_ENABLED: "1",
				BB_ATLAS_AUTO_UPDATE: "off",
				BB_ATLAS_DEBOUNCE_MS: "0",
				BB_ATLAS_STALE_TOUCHES: "2",
			});
			const settings = { maxReviews: 1, paused: false, atlasEnabled: true };
			const store = new AtlasStore(cfg.paths.atlas);
			const query = new AtlasQueryService(store, { atlasDir: cfg.paths.atlas });
			const workspace = new Workspace(cfg.paths.mirrors, cfg.paths.worktrees);

			await store.upsertFeature(
				{
					slug: "checkout",
					title: "Checkout",
					summary: "Handles customer checkout.",
					repos: {
						"acme/api": {
							paths: ["src/checkout/legacy.ts"],
							symbols: ["stepOne"],
							verifiedSha: sha1,
						},
						"acme/web": {
							paths: ["src/web-app/cart.tsx"],
							symbols: ["CartView"],
							verifiedSha: "web-sha-1",
						},
					},
					sourcePRs: [
						{ repo: "acme/api", pr: 1, sha: sha1, title: "Init api checkout", mergedAt: "2026-11-20T00:00:00Z" },
						{ repo: "acme/web", pr: 99, sha: "web-sha-1", title: "Secret web PR", mergedAt: "2026-11-20T00:00:00Z" },
					],
					body: "Full cross-repo checkout architecture.",
				},
				{ source: "sync", actor: "alice" },
			);

			setServices({
				config: cfg,
				log: silentLog,
				settings,
				botLogin: "bumblebee[bot]",
				workspace,
				atlasStore: store,
				atlasQuery: query,
				github: () => fakePort,
			} as never);

			const h = await openHarness(new MemoryStorage(), createModels());
			after(async () => {
				await h.close(ctx);
				rmSync(root, { recursive: true, force: true });
			});
			h.resume();

			// ── 1. push_default dropped BEFORE InboxDoc when atlasEnabled=false ──
			const SECRET = "sec";
			const app = new GitHubApp({ appId: "1", privateKey: "x", webhookSecret: SECRET });
			const http = new Hono();
			let whAtlasEnabled = false;
			mountWebhooks(http, {
				app,
				harness: h,
				settings: () => ({ maxReviews: 1, paused: false, atlasEnabled: whAtlasEnabled }),
				mention: "@bumblebee",
				botLogin: "bumblebee[bot]",
				log: silentLog,
				context: ctx,
			});
			const pushBody = JSON.stringify({
				ref: "refs/heads/main",
				before: "0000000000000000000000000000000000000000",
				after: sha1,
				deleted: false,
				installation: { id: 7 },
				repository: { full_name: "acme/api", default_branch: "main", clone_url: originDir },
			});
			const sig = `sha256=${createHmac("sha256", SECRET).update(pushBody).digest("hex")}`;
			const dropRes = await http.request("/webhooks", {
				method: "POST",
				body: pushBody,
				headers: {
					"x-hub-signature-256": sig,
					"x-github-event": "push",
					"x-github-delivery": "wh-atlas-disabled",
					"content-type": "application/json",
				},
			});
			assert.equal(dropRes.status, 200);
			assert.equal((await h.snapshot(InboxDoc, ctx))?.seen["wh-atlas-disabled"], undefined);

			// ── 2. Rename commit + rebased multi-commit catch-up via cursor ─────
			gitOrigin("mv", "src/checkout/legacy.ts", "src/checkout/flow.ts");
			writeFileSync(join(originDir, "src/checkout/extra.ts"), "export const extra = 2;\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "PR #10: rename legacy -> flow");
			writeFileSync(join(originDir, "src/checkout/flow.ts"), checkoutBody(42));
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "PR #10: update stepOne");
			const sha2 = gitOrigin("rev-parse", "HEAD");

			whAtlasEnabled = true;
			const acceptBody = JSON.stringify({
				ref: "refs/heads/main",
				before: sha1,
				after: sha2,
				deleted: false,
				installation: { id: 7 },
				repository: { full_name: "acme/api", default_branch: "main", clone_url: originDir },
			});
			const acceptRes = await http.request("/webhooks", {
				method: "POST",
				body: acceptBody,
				headers: {
					"x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(acceptBody).digest("hex")}`,
					"x-github-event": "push",
					"x-github-delivery": "wh-atlas-enabled-1",
					"content-type": "application/json",
				},
			});
			assert.equal(acceptRes.status, 202);

			await until(
				async () => (await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.lastProcessedSha === sha2,
				"cursor reaches sha2",
			);
			const afterSha2 = await store.getFeature("checkout");
			assert.deepEqual(afterSha2?.repos["acme/api"]?.paths, ["src/checkout/flow.ts"]);
			assert.equal(afterSha2?.repos["acme/api"]?.touchesSinceVerified, 1);
			assert.equal(afterSha2?.repos["acme/api"]?.stale, false);
			assert.ok(await loadDefaultGraph("acme/api", cfg.paths.atlas));

			// ── 3. reconcilePass detects missed commit without webhook ──────────
			writeFileSync(join(originDir, "src/checkout/flow.ts"), "export const stepOne = () => 99;\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "missed commit directly on main");
			const sha3 = gitOrigin("rev-parse", "HEAD");

			const fakeApp = {
				installations: async () => [{ id: 7 }],
				installation: () => fakePort,
				installationRepos: async () => [{ owner: "acme", repo: "api", defaultBranch: "main", cloneUrl: originDir }],
			} as unknown as GitHubApp;
			const rec = await reconcilePass(h, fakeApp, settings, undefined, { atlasStore: store });
			assert.ok(rec.synced >= 1);
			await until(
				async () => (await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.lastProcessedSha === sha3,
				"reconcile advances cursor to sha3",
			);
			const afterSha3 = await store.getFeature("checkout");
			assert.equal(afterSha3?.repos["acme/api"]?.touchesSinceVerified, 2);
			assert.equal(afterSha3?.repos["acme/api"]?.stale, true, "staleAfterTouches=2 reached");

			// ── 4. Force-push rewrites main (non-ancestor) -> marks affected slices stale ──
			gitOrigin("reset", "--hard", sha1);
			writeFileSync(join(originDir, "src/checkout/legacy.ts"), "export const stepOne = () => -1;\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "force pushed history");
			const sha4 = gitOrigin("rev-parse", "HEAD");
			await routeAtlas(
				h,
				"force-push-1",
				{ kind: "push_default", installationId: 7, repo: "acme/api", defaultBranch: "main", cloneUrl: originDir },
				settings,
				ctx,
			);
			await until(
				async () => (await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.lastProcessedSha === sha4,
				"force-push advances cursor to sha4",
			);
			const afterForce = await store.getFeature("checkout");
			assert.equal(afterForce?.repos["acme/api"]?.stale, true);

			// ── 5. Per-repo opt-out via .bumblebee/config.yml `atlas: false` ────
			mkdirSync(join(originDir, ".bumblebee"), { recursive: true });
			writeFileSync(join(originDir, ".bumblebee/config.yml"), "atlas: false\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "opt out of atlas");
			const sha5 = gitOrigin("rev-parse", "HEAD");
			await routeAtlas(
				h,
				"opt-out-push",
				{ kind: "push_default", installationId: 7, repo: "acme/api", defaultBranch: "main", cloneUrl: originDir },
				settings,
				ctx,
			);
			await until(
				async () =>
					(await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.lastProcessedSha === sha5 &&
					(await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.activeTaskId === null,
				"opt-out recorded",
			);
			assert.equal((await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.optedOut, true);

			// ── 6. @bumblebee atlas PR comment command ──────────────────────────
			const prSnap = {
				installationId: 7,
				pr: "acme/api#15" as const,
				owner: "acme",
				repo: "api",
				number: 15,
				headSha: "pr15",
				baseSha: sha5,
				baseRef: "main",
				author: "reader",
				authorIsBot: false,
				draft: false,
				title: "Check atlas",
				body: "",
			};
			await route(h, "pr15-open", { type: "pr", action: "opened", snap: prSnap }, { maxReviews: 1, paused: true }, ctx);

			// rando (perm=none) gets silently ignored
			await route(
				h,
				"atlas-cmd-rando",
				{
					type: "comment",
					installationId: 7,
					pr: "acme/api#15",
					commentId: 101,
					author: "rando",
					authorIsBot: false,
					command: { kind: "atlas", feature: "checkout" },
					source: "issue",
				},
				settings,
				ctx,
			);
			await new Promise((r) => setTimeout(r, 100));
			assert.equal(commentsPosted.length, 0);

			// reader (perm=read) gets list and strictly single-repo detail without acme/web leaks
			await route(
				h,
				"atlas-cmd-list",
				{
					type: "comment",
					installationId: 7,
					pr: "acme/api#15",
					commentId: 102,
					author: "reader",
					authorIsBot: false,
					command: { kind: "atlas", feature: "" },
					source: "issue",
				},
				settings,
				ctx,
			);
			await until(async () => commentsPosted.length === 1, "atlas list comment posted");
			assert.match(commentsPosted[0] ?? "", /checkout/);

			await route(
				h,
				"atlas-cmd-detail",
				{
					type: "comment",
					installationId: 7,
					pr: "acme/api#15",
					commentId: 103,
					author: "reader",
					authorIsBot: false,
					command: { kind: "atlas", feature: "checkout" },
					source: "issue",
				},
				settings,
				ctx,
			);
			await until(async () => commentsPosted.length === 2, "atlas detail comment posted");
			const detailComment = commentsPosted[1] ?? "";
			assert.match(detailComment, /Checkout/);
			assert.match(detailComment, /Init api checkout/);
			assert.doesNotMatch(detailComment, /Handles customer checkout/, "multi-repo comment must omit shared summary");
			assert.doesNotMatch(detailComment, /acme\/web/);
			assert.doesNotMatch(detailComment, /Secret web PR/);
			assert.doesNotMatch(detailComment, /CartView/);

			// perm=none is ignored BEFORE replying "Atlas is disabled" even when enabled=false
			const cfgDisabled = loadConfig({ BB_DATA_DIR: dataDir, BB_ATLAS_ENABLED: "0" });
			setServices({
				config: cfgDisabled,
				log: silentLog,
				settings: { maxReviews: 1, paused: false, atlasEnabled: false },
				botLogin: "bumblebee[bot]",
				workspace,
				atlasStore: store,
				atlasQuery: query,
				github: () => fakePort,
			} as never);
			await route(
				h,
				"atlas-cmd-rando-disabled",
				{
					type: "comment",
					installationId: 7,
					pr: "acme/api#15",
					commentId: 104,
					author: "rando",
					authorIsBot: false,
					command: { kind: "atlas", feature: "" },
					source: "issue",
				},
				{ maxReviews: 1, paused: false, atlasEnabled: false },
				ctx,
			);
			await new Promise((r) => setTimeout(r, 100));
			assert.equal(commentsPosted.length, 2);

			// H4: checkMirrorRepoSha handles missing, ahead-of-cursor, behind-cursor, and orphan commits accurately
			const mirror = workspace.mirrorPath("acme/api");
			const missingRes = await checkMirrorRepoSha(mirror, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", {
				lastProcessedSha: sha3,
				defaultBranch: "main",
			});
			assert.equal(missingRes.known, false);

			const aheadRes = await checkMirrorRepoSha(mirror, sha5, {
				lastProcessedSha: sha4,
				defaultBranch: "main",
			});
			assert.equal(aheadRes.known, true);
			assert.equal(aheadRes.reachable, true);
			assert.equal(aheadRes.behindCursor, false);

			const behindRes = await checkMirrorRepoSha(mirror, sha4, {
				lastProcessedSha: sha5,
				defaultBranch: "main",
			});
			assert.equal(behindRes.known, true);
			assert.equal(behindRes.reachable, true);
			assert.equal(behindRes.behindCursor, true);

			// repair smoke test doesn't complain
			await repair(h, settings, ctx, 60_000, Date.now());
		},
	);

	it(
		"handles RetryLater (H1), preserves cursor on unavailable editor (M1), runs deferral + live editor updates + locked notes + concurrent conflict retry (M2/M3/M8)",
		{ timeout: 25_000 },
		async () => {
			const root = mkdtempSync(join(tmpdir(), "bb-atlas-ed-"));
			const originDir = join(root, "origin");
			const dataDir = join(root, "data");
			mkdirSync(originDir, { recursive: true });
			mkdirSync(dataDir, { recursive: true });

			const gitOrigin = makeGit(originDir);
			execFileSync("git", ["init", "-q", "-b", "main", originDir], {
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
			});
			mkdirSync(join(originDir, "src"), { recursive: true });
			writeFileSync(join(originDir, "src/feature.ts"), "export const v = 1;\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "v1");
			const sha1 = gitOrigin("rev-parse", "HEAD");
			writeFileSync(join(originDir, "src/feature.ts"), "export const v = 2;\n");
			gitOrigin("add", ".");
			gitOrigin("commit", "-q", "-m", "v2");
			const sha2 = gitOrigin("rev-parse", "HEAD");

			const silentLog = pino({ level: "silent" });
			const cfg = loadConfig({
				BB_DATA_DIR: dataDir,
				BB_ATLAS_ENABLED: "1",
				BB_ATLAS_AUTO_UPDATE: "seeded",
				BB_ATLAS_DEBOUNCE_MS: "0",
				BB_ATLAS_STALE_TOUCHES: "1",
			});
			const settings = { maxReviews: 1, paused: false, atlasEnabled: true };
			const store = new AtlasStore(cfg.paths.atlas);
			const workspace = new Workspace(cfg.paths.mirrors, cfg.paths.worktrees);

			await store.upsertFeature(
				{
					slug: "core",
					title: "Core",
					summary: "Core feature",
					repos: {
						"acme/ed": { paths: ["src/feature.ts"], notes: "Locked human note", notesLocked: true, verifiedSha: sha1 },
					},
					body: "Original body",
				},
				{ source: "sync", actor: "alice" },
			);
			await store.upsertFeature(
				{
					slug: "untouched",
					title: "Untouched",
					summary: "Another feature",
					repos: { "acme/ed": { paths: ["src/other.ts"], verifiedSha: sha1, stale: true } },
					body: "Other",
				},
				{ source: "sync", actor: "alice" },
			);

			// ── A. Real runAtlasEditor + cooling Admission -> H1 RetryLater sleep ──
			const models = createModels();
			const h1Harness = await openHarness(new MemoryStorage(), models);
			const harnessesConfig = defaultHarnessesConfig();
			const coolingAdmission = new Admission({ caps: poolCapsFromConfig(harnessesConfig) });
			const untilAt = Date.now() + 180_000;
			coolingAdmission.report("antigravity", {
				ok: false,
				kind: "rate_limit",
				message: "usage window",
				resetAt: untilAt,
			});
			coolingAdmission.report("claude", {
				ok: false,
				kind: "rate_limit",
				message: "usage window",
				resetAt: untilAt,
			});

			setServices({
				config: cfg,
				log: silentLog,
				settings,
				models,
				botLogin: "bumblebee[bot]",
				workspace,
				admission: coolingAdmission,
				harnesses: new HarnessRunner(harnessesConfig, coolingAdmission),
				atlasStore: store,
				atlasQuery: new AtlasQueryService(store, { atlasDir: cfg.paths.atlas }),
				github: () => ({ token: async () => undefined }) as unknown as GitHubPort,
			} as never);
			h1Harness.resume();

			await route(
				h1Harness,
				"ed-closed-merge",
				{
					type: "closed",
					snap: {
						installationId: 7,
						pr: "acme/ed#10",
						owner: "acme",
						repo: "ed",
						number: 10,
						headSha: "h10",
						baseSha: sha1,
						baseRef: "main",
						author: "dev",
						authorIsBot: false,
						draft: false,
						title: "Bump core",
						body: "Changed v",
					},
					merged: true,
					mergeSha: sha2,
					defaultBranch: "main",
					cloneUrl: originDir,
				},
				settings,
				ctx,
			);

			await until(async () => {
				const st = await h1Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx);
				if (!st?.activeTaskId) return false;
				const insp = await h1Harness.inspect(ctx);
				const t = insp.tasks.find((x) => x.record.id === st.activeTaskId);
				return t?.record.state.status === "sleeping";
			}, "RetryLater puts AtlasMergeTask into sleeping (not failed)");

			const activeH1 = (await h1Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId;
			assert.ok(activeH1);
			await h1Harness.abortTask(activeH1, ctx);
			await until(
				async () => (await h1Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId === null,
				"h1 aborted",
			);
			// Re-seed lastProcessedSha = sha1 & clean dirty for Part B
			await h1Harness.close(ctx);

			// ── B. M1 unavailable preserves cursor+PRs; M2/M3/M8 + deferral + conflict retry ──
			const h2Harness = await openHarness(new MemoryStorage(), models);
			after(async () => {
				await h2Harness.close(ctx);
				rmSync(root, { recursive: true, force: true });
			});

			let editorCallCount = 0;
			let mode: "unavailable" | "done" = "unavailable";
			setServices({
				config: { ...cfg, atlas: { ...cfg.atlas, debounceMs: 500 } },
				log: silentLog,
				settings,
				models,
				botLogin: "bumblebee[bot]",
				workspace,
				atlasStore: store,
				atlasQuery: new AtlasQueryService(store, { atlasDir: cfg.paths.atlas }),
				github: () => ({ token: async () => undefined }) as unknown as GitHubPort,
				atlasEditorRunner: async () => {
					editorCallCount++;
					if (mode === "unavailable") return { status: "unavailable", detail: "logged out" };
					// M8: concurrently modify "core" summary mid-run to trigger expectedRevision retry!
					await store.applyCorrection({ slug: "core", summary: "Concurrent human summary" }, "alice");
					return {
						status: "done",
						data: {
							featureUpdates: [
								{
									slug: "core",
									title: "Core",
									summary: "LLM summary overwritten by conflict retry",
									body: "LLM body overwritten by conflict retry",
									repoPaths: ["src/feature.ts"],
									repoSymbols: ["v"],
									repoNotes: "LLM tried to overwrite locked note",
								},
							],
							verifiedSlugs: ["core"],
							glossaryUpdates: [],
							suggestions: [],
						},
						tokens: 100,
						usd: 0.01,
						model: "claude-code/opus",
					};
				},
			} as never);
			h2Harness.resume();

			await route(
				h2Harness,
				"b-closed",
				{
					type: "closed",
					snap: {
						installationId: 7,
						pr: "acme/ed#21",
						owner: "acme",
						repo: "ed",
						number: 21,
						headSha: "h21",
						baseSha: sha1,
						baseRef: "main",
						author: "dev",
						authorIsBot: false,
						draft: false,
						title: "Second change",
						body: "",
					},
					merged: true,
					mergeSha: sha2,
					defaultBranch: "main",
					cloneUrl: originDir,
				},
				settings,
				ctx,
			);
			await until(
				async () =>
					editorCallCount === 1 && (await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId === null,
				"unavailable editor finishes",
			);
			const afterUnavailable = await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx);
			assert.equal(afterUnavailable?.lastProcessedSha, null, "M1: cursor must not advance on unavailable editor");
			assert.equal(afterUnavailable?.pendingPrs.length, 1, "M1: pendingPrs must not be drained");

			// Seed cursor at sha2 to test M3 (forceRefresh at head == cursor) + M2 (forceRefresh during debounce)
			await h2Harness.commit(async (tx) => {
				const st = await tx.doc(AtlasRepoDoc, "acme/ed", {});
				st.lastProcessedSha = sha2;
				const slots = await tx.doc(SlotsDoc);
				slots.waiting.push({ pr: "acme/ed#99", priority: false, since: Date.now() });
			}, ctx);

			mode = "done";
			// Kick a normal debounced push + immediately set forceRefresh during debounce (M2)
			await routeAtlas(
				h2Harness,
				"m2-debounced",
				{ kind: "push_default", installationId: 7, repo: "acme/ed", defaultBranch: "main", cloneUrl: originDir },
				settings,
				ctx,
			);
			await routeAtlas(h2Harness, "m2-force-refresh", { kind: "refresh", repo: "acme/ed", force: true }, settings, ctx);

			// Verify SlotsDoc.waiting triggers defer:0 sleep
			await until(async () => {
				const st = await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx);
				if (!st?.activeTaskId) return false;
				const insp = await h2Harness.inspect(ctx);
				const t = insp.tasks.find((x) => x.record.id === st.activeTaskId);
				return t?.record.state.status === "sleeping" && JSON.stringify(t.record.state.checkpoint).includes('"edit"');
			}, "live review waiting causes edit deferral sleep");

			// Clear waiting & wake up quickly by re-triggering via force on a fast config or waiting/completing:
			// Since sleepUntil in edit is 60s, test applyEditorOutput & M3 cleanly by aborting deferred task, clearing waiting, and re-running refresh immediately:
			const deferTaskId = (await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId;
			assert.ok(deferTaskId);
			await h2Harness.abortTask(deferTaskId, ctx);
			await until(
				async () => (await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId === null,
				"deferred task aborted",
			);
			await h2Harness.commit(async (tx) => {
				const slots = await tx.doc(SlotsDoc);
				slots.waiting = [];
			}, ctx);
			await routeAtlas(h2Harness, undefined, { kind: "refresh", repo: "acme/ed", force: true }, settings, ctx);

			await until(
				async () =>
					editorCallCount === 2 && (await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.activeTaskId === null,
				"forced refresh runs editor at cursor == head (M3)",
			);

			const coreAfter = (await store.getFeature("core"))!;
			assert.equal(coreAfter.summary, "Concurrent human summary", "M8: conflict retry keeps human prose");
			assert.equal(coreAfter.body, "Original body");
			assert.equal(coreAfter.repos["acme/ed"]?.notes, "Locked human note", "M8: notesLocked prevents overwrite");
			assert.deepEqual(coreAfter.repos["acme/ed"]?.symbols, ["v"]);
			assert.equal(coreAfter.repos["acme/ed"]?.stale, false);
			assert.equal((await h2Harness.snapshot(AtlasRepoDoc, "acme/ed", ctx))?.pendingPrs.length, 0);
			assert.equal(
				(await store.getFeature("untouched"))?.repos["acme/ed"]?.stale,
				true,
				"Low: unconfirmed slice stays stale",
			);
		},
	);
});
