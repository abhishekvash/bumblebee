import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AtlasQueryService } from "../src/atlas/query.ts";
import { tokenize } from "../src/atlas/search.ts";
import { AtlasStore } from "../src/atlas/store.ts";
import { type ImportGraph, loadDefaultGraph, saveDefaultGraph, whoUses } from "../src/index/imports.ts";

describe("atlas/query, search & blast radius", () => {
	it("splits camelCase/snake_case identifiers, ranks BM25 hits, maps blast radius, and filters opted-out repos", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-atlas-query-"));
		after(() => rmSync(dir, { recursive: true, force: true }));

		assert.deepEqual(tokenize("createCheckoutSession_v2"), ["create", "checkout", "session", "v2"]);

		const store = new AtlasStore(dir);
		await store.upsertFeature(
			{
				slug: "auth",
				title: "Session Authentication",
				summary: "Validates JWT and session cookies.",
				kind: "subsystem",
				tags: ["security"],
				repos: {
					"acme/api": { paths: ["src/auth/verify.ts"], symbols: ["verifySessionToken"], verifiedSha: "s1" },
				},
				body: "Verifies bearer JWTs.",
			},
			{ source: "sync", actor: "alice" },
		);
		await store.upsertFeature(
			{
				slug: "checkout",
				title: "Checkout & Payment Capture",
				summary: "Creates checkout session and captures funds.",
				kind: "product",
				tags: ["payments"],
				dependsOn: ["auth"],
				repos: {
					"acme/api": {
						paths: ["src/checkout/"],
						symbols: ["capturePaymentIntent"],
						notes: "Uses verifySessionToken before capture",
						verifiedSha: "s1",
					},
					"acme/web": { paths: ["src/pages/Checkout.tsx"], symbols: ["CheckoutView"], verifiedSha: "w1" },
				},
				sourcePRs: [
					{ repo: "acme/api", pr: 10, sha: "s1", title: "API capture", mergedAt: "2026-11-20T00:00:00Z" },
					{ repo: "acme/web", pr: 20, sha: "w1", title: "Web UI", mergedAt: "2026-11-21T00:00:00Z" },
				],
				body: "Coordinates checkout across web and backend.",
			},
			{ source: "sync", actor: "alice" },
		);
		await store.upsertFeature(
			{
				slug: "secret-repo-only",
				title: "Secret Feature",
				summary: "Opted out repository feature",
				repos: { "acme/opted-out": { paths: ["src/secret.ts"] } },
				body: "Hidden",
			},
			{ source: "sync", actor: "alice" },
		);
		await store.upsertGlossary(
			[
				{
					term: "Payment Intent",
					aliases: ["PI", "captureIntent"],
					meaning: "Tracks an authorized payment awaiting capture.",
					features: ["checkout"],
					refs: [{ repo: "acme/api", path: "src/checkout/capture.ts", symbol: "capturePaymentIntent" }],
					pinned: true,
				},
			],
			{ source: "sync", actor: "alice" },
		);

		const graph: ImportGraph = {
			sha: "s1",
			imports: {
				"src/checkout/handler.ts": ["src/auth/verify.ts"],
				"src/cron/cleanup.ts": ["src/checkout/handler.ts"],
			},
			importedBy: {
				"src/auth/verify.ts": ["src/checkout/handler.ts"],
				"src/checkout/handler.ts": ["src/cron/cleanup.ts"],
			},
		};
		await saveDefaultGraph("acme/api", graph, dir);
		const loaded = await loadDefaultGraph("acme/api", dir);
		assert.equal(loaded?.graph.sha, "s1");
		assert.deepEqual(
			whoUses(graph, ["src/auth/verify.ts"], 2).map((u) => `${u.file}:${u.hops}`),
			["src/checkout/handler.ts:1", "src/cron/cleanup.ts:2"],
		);

		const optedOut = new Set(["acme/opted-out"]);
		const query = new AtlasQueryService(store, {
			atlasDir: dir,
			isRepoOptedOut: async (repo) => optedOut.has(repo),
		});

		// Opted-out repo hidden in list and get
		const listed = await query.list();
		assert.deepEqual(
			listed.map((f) => f.slug),
			["auth", "checkout"],
		);
		assert.equal(await query.get("secret-repo-only"), undefined);

		// Reverse usedBy computed
		const authDetail = await query.get("auth");
		assert.deepEqual(authDetail?.usedBy, ["checkout"]);

		// Search matches symbols & aliases
		const hit = await query.search("capturePaymentIntent");
		assert.equal(hit.features[0]?.slug, "checkout");
		const aliasHit = await query.search("settled captureIntent");
		assert.equal(aliasHit.glossary[0]?.term, "Payment Intent");

		// forPaths maps changed auth file -> direct match + blast radius into checkout + unmapped cron
		const fp = await query.forPaths("acme/api", ["src/auth/verify.ts"]);
		assert.deepEqual(
			fp.matches.map((m) => m.page.slug),
			["auth"],
		);
		assert.deepEqual(
			fp.blastRadius.affectedFeatures.map((af) => af.slug),
			["checkout"],
		);
		assert.deepEqual(
			fp.blastRadius.unmappedDependents.map((d) => d.file),
			["src/cron/cleanup.ts"],
		);
		assert.match(fp.markdown, /Approximate static import graph only/);

		// getForRepoComment strictly hides acme/web paths, symbols, PRs, and multi-repo shared summary/pins
		const commentView = await query.getForRepoComment("checkout", "acme/api");
		assert.ok(commentView);
		assert.equal(commentView.multiRepo, true);
		assert.equal(commentView.summary, undefined);
		assert.deepEqual(commentView.pinned, []);
		assert.deepEqual(
			commentView.sourcePRs.map((p) => p.repo),
			["acme/api"],
		);
		assert.equal(JSON.stringify(commentView).includes("acme/web"), false);
		assert.equal(JSON.stringify(commentView).includes("CheckoutView"), false);

		const singleCommentView = await query.getForRepoComment("auth", "acme/api");
		assert.ok(singleCommentView);
		assert.equal(singleCommentView.multiRepo, false);
		assert.equal(singleCommentView.summary, "Validates JWT and session cookies.");

		// M6: strictRepoOnly search hides cross-repo symbols/notes/paths of sibling repos and multi-repo shared body
		const leakedPathSearch = await query.search("pages", { repo: "acme/api", strictRepoOnly: true });
		assert.equal(leakedPathSearch.features.length, 0);
		const leakedBodySearch = await query.search("coordinates backend", { repo: "acme/api", strictRepoOnly: true });
		assert.equal(leakedBodySearch.features.length, 0);
		const unrestricted = await query.search("pages", { repo: "acme/api" });
		assert.equal(unrestricted.features.length, 0, "repo filter alone scopes scored paths/symbols/notes to acme/api");
		const commentList = await query.listForRepoComment("acme/api");
		assert.equal(commentList.find((c) => c.slug === "checkout")?.summary, undefined);
		assert.equal(commentList.find((c) => c.slug === "auth")?.summary, "Validates JWT and session cookies.");
	});
});
