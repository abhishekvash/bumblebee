import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { readLocalBundle, writeLocalBundle } from "../src/atlas/bundle.ts";
import {
	normalizeAtlasPath,
	parseFeatureMarkdown,
	serializeFeatureMarkdown,
	validateBundle,
} from "../src/atlas/schema.ts";
import { AtlasStore, RevertConflictError, RevisionConflictError } from "../src/atlas/store.ts";

describe("atlas/schema, bundle & store", () => {
	it("normalizes paths, rejects traversal, and round-trips Markdown/YAML with secret redaction", () => {
		assert.equal(normalizeAtlasPath("./src/billing//refund.ts"), "src/billing/refund.ts");
		assert.equal(normalizeAtlasPath("/src/billing/"), "src/billing/");
		assert.throws(() => normalizeAtlasPath("../secrets.txt"));
		assert.throws(() => normalizeAtlasPath("src/../secrets.txt"));
		assert.throws(() => normalizeAtlasPath("src\\windows\\file.ts"));

		const md = serializeFeatureMarkdown({
			slug: "refunds",
			title: "Refunds",
			summary: "Handles full and partial refunds with key sk-ant-abcdefghijklmnopqrstuvwx",
			kind: "product",
			tags: ["billing"],
			dependsOn: ["auth"],
			revision: 2,
			lockedFields: ["summary"],
			repos: {
				"acme/api": {
					paths: ["src/billing/refund.ts"],
					symbols: ["issueRefund"],
					notes: "Never exceed captured amount",
					verifiedSha: "abc1234",
					touchesSinceVerified: 0,
					stale: false,
				},
			},
			pinned: [
				{ id: "pin-11111111", text: "Always check ledger hold", author: "alice", createdAt: "2026-11-01T00:00:00Z" },
			],
			sourcePRs: [
				{
					repo: "acme/api",
					pr: 42,
					sha: "abc1234",
					title: "Add refund guard",
					mergedAt: "2026-11-01T00:00:00Z",
				},
			],
			updatedAt: "2026-11-01T00:00:00Z",
			body: "## Flow\nRefund hits Stripe with ghp_123456789012345678901234567890123456.",
		});
		assert.doesNotMatch(md, /sk-ant-abcdefghijklmnopqrstuvwx/);
		assert.doesNotMatch(md, /ghp_123456789012345678901234567890123456/);
		const parsed = parseFeatureMarkdown(md);
		assert.equal(parsed.slug, "refunds");
		assert.equal(parsed.revision, 2);
		assert.deepEqual(parsed.lockedFields, ["summary"]);
		assert.equal(parsed.pinned.length, 1);
		assert.equal(parsed.repos["acme/api"]?.verifiedSha, "abc1234");
	});

	it("enforces pinned notes, cross-repo slices, lockedFields, optimistic revisions, and journal revert", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-atlas-store-"));
		after(() => rmSync(dir, { recursive: true, force: true }));
		const store = new AtlasStore(dir);

		// Seed a multi-repo page
		const created = await store.upsertFeature(
			{
				slug: "checkout",
				title: "Checkout Flow",
				summary: "Cart to payment capture across web and api.",
				kind: "product",
				tags: ["payments"],
				dependsOn: ["auth"],
				repos: {
					"acme/web": { paths: ["src/checkout/"], symbols: ["CheckoutPage"], verifiedSha: "w1" },
					"acme/api": { paths: ["src/api/checkout.ts"], symbols: ["createSession"], verifiedSha: "a1" },
				},
				body: "Original multi-repo body",
			},
			{ source: "sync", actor: "alice" },
		);
		assert.equal(created.revision, 1);

		const { pin } = await store.pinNote("checkout", { text: "Idempotency key is mandatory", author: "alice" });
		assert.equal((await store.getFeature("checkout"))?.revision, 2);

		// Revision conflict rejects stale update
		await assert.rejects(
			() =>
				store.upsertFeature(
					{
						slug: "checkout",
						title: "Stale",
						summary: "Stale",
						repos: { "acme/api": { paths: ["src/api/checkout.ts"] } },
						body: "x",
					},
					{ source: "mcp", actor: "bob", expectedRevision: 1 },
				),
			RevisionConflictError,
		);

		// Editor update for acme/api must NOT overwrite acme/web slice, pinned[], dependsOn[], or multi-repo shared text
		const afterEditor = await store.upsertFeature(
			{
				slug: "checkout",
				title: "Hijacked Title",
				summary: "Hijacked Summary",
				dependsOn: ["evil-dep"],
				repos: {
					"acme/api": {
						paths: ["src/api/checkout.ts", "src/api/capture.ts"],
						symbols: ["createSession", "captureIntent"],
						notes: "API capture notes",
					},
				},
				pinned: [],
				body: "Hijacked Body",
			},
			{ source: "editor", actor: "bumblebee-atlas-editor", restrictRepo: "acme/api" },
		);
		assert.equal(afterEditor.title, "Checkout Flow");
		assert.equal(afterEditor.summary, "Cart to payment capture across web and api.");
		assert.equal(afterEditor.body, "Original multi-repo body");
		assert.deepEqual(afterEditor.dependsOn, ["auth"]);
		assert.equal(afterEditor.pinned.length, 1);
		assert.equal(afterEditor.pinned[0]?.id, pin.id);
		assert.ok(afterEditor.repos["acme/web"]);
		assert.deepEqual(afterEditor.repos["acme/api"]?.paths, ["src/api/checkout.ts", "src/api/capture.ts"]);

		// Single-repo page respects lockedFields after atlas_correct
		await store.upsertFeature(
			{
				slug: "rate-limit",
				title: "Rate Limiter",
				summary: "Initial summary",
				kind: "subsystem",
				repos: { "acme/api": { paths: ["src/rate-limit.ts"], verifiedSha: "a1" } },
				body: "Initial body",
			},
			{ source: "sync", actor: "alice" },
		);
		const corrected = await store.applyCorrection({ slug: "rate-limit", summary: "Human verified summary" }, "alice");
		assert.deepEqual(corrected.lockedFields, ["summary"]);

		const editorSingle = await store.upsertFeature(
			{
				slug: "rate-limit",
				title: "Updated Title",
				summary: "Editor tried to overwrite summary",
				repos: { "acme/api": { paths: ["src/rate-limit.ts"] } },
				body: "Updated body",
			},
			{ source: "editor", actor: "bumblebee-atlas-editor", restrictRepo: "acme/api" },
		);
		assert.equal(editorSingle.summary, "Human verified summary");
		assert.equal(editorSingle.body, "Updated body");
		assert.equal(editorSingle.title, "Updated Title");

		// Journal + revert restores previous state
		const journal = await store.listJournal(10);
		const lastEntry = journal[0]!;
		await store.revertJournalEntry(lastEntry.id, "alice");
		assert.equal((await store.getFeature("rate-limit"))?.body, "Initial body");
	});

	it("handles idempotent deterministic renames/deletes/staleness, pinned glossary protection, and local bundles", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-atlas-rec-"));
		const bundleDir = join(dir, "draft");
		after(() => rmSync(dir, { recursive: true, force: true }));
		const store = new AtlasStore(dir);

		await store.upsertFeature(
			{
				slug: "billing",
				title: "Billing",
				summary: "Invoices and charges",
				repos: {
					"acme/api": {
						paths: ["src/billing/invoice.ts", "src/billing/dead.ts", "src/old-dir/", "src/billing/**/*.ts"],
						verifiedSha: "sha0",
					},
				},
				body: "Body",
			},
			{ source: "sync", actor: "alice" },
		);

		// First application at sha1
		const r1 = await store.recordRepoChanges("acme/api", {
			sha: "sha1",
			renames: {
				"src/billing/invoice.ts": "src/billing/invoices.ts",
				"src/old-dir/a.ts": "src/new-dir/a.ts",
			},
			deleted: new Set(["src/billing/dead.ts"]),
			changedPaths: ["src/billing/invoices.ts", "src/new-dir/a.ts", "src/billing/dead.ts"],
			staleAfterTouches: 2,
			dirEmptyAtHead: () => true,
		});
		assert.deepEqual(r1.matchedSlugs, ["billing"]);
		assert.equal(r1.alreadyApplied, false);

		// Crash-replay at same sha1 MUST NOT double-count
		const replay = await store.recordRepoChanges("acme/api", {
			sha: "sha1",
			renames: {},
			deleted: new Set(["src/billing/dead.ts"]),
			changedPaths: ["src/billing/invoices.ts"],
			staleAfterTouches: 2,
		});
		assert.equal(replay.alreadyApplied, true);
		const after1 = (await store.getFeature("billing"))!.repos["acme/api"]!;
		assert.equal(after1.touchesSinceVerified, 1);
		assert.equal(after1.stale, false);
		assert.deepEqual(after1.paths, ["src/billing/invoices.ts", "src/new-dir/", "src/billing/**/*.ts"]);

		// Second touch flips stale -> true; markVerified clears it
		await store.recordRepoChanges("acme/api", {
			sha: "sha2",
			renames: {},
			deleted: new Set(),
			changedPaths: ["src/billing/invoices.ts"],
			staleAfterTouches: 2,
		});
		assert.equal((await store.getFeature("billing"))!.repos["acme/api"]!.stale, true);

		await store.markVerified(["billing"], "acme/api", "sha2", [
			{ repo: "acme/api", pr: 9, sha: "sha2", title: "Rename invoice", mergedAt: "2026-11-22T00:00:00Z" },
		]);
		const verified = (await store.getFeature("billing"))!.repos["acme/api"]!;
		assert.equal(verified.stale, false);
		assert.equal(verified.touchesSinceVerified, 0);
		assert.equal(verified.verifiedSha, "sha2");

		// Pinned glossary entries resist editor deletion/edits
		await store.upsertGlossary(
			[
				{
					term: "Captured Amount",
					aliases: ["settledAmount"],
					meaning: "Authoritative cents settled",
					features: ["billing"],
					refs: [{ repo: "acme/api", path: "src/billing/invoices.ts" }],
					pinned: true,
				},
			],
			{ source: "mcp", actor: "alice" },
		);
		await store.upsertGlossary(
			[
				{
					term: "Captured Amount",
					aliases: [],
					meaning: "LLM tried to overwrite",
					features: [],
					refs: [],
					pinned: false,
				},
			],
			{ source: "editor", actor: "bumblebee-atlas-editor", deleteTerms: ["Captured Amount"] },
		);
		const gloss = await store.getGlossary();
		assert.equal(gloss[0]?.meaning, "Authoritative cents settled");

		// Local bundle write/read/validate + importBundle pin merge & revert
		await store.pinNote("billing", { text: "Server pin", author: "alice" });
		const exported = await store.exportBundle();
		await writeLocalBundle(bundleDir, exported);
		const readBack = await readLocalBundle(bundleDir);
		assert.deepEqual(readBack.errors, []);
		assert.equal(readBack.bundle.features.length, 1);

		// Simulate bundle without server pin: importBundle keeps server pins unless replacePins=true
		const strippedBundle = {
			...readBack.bundle,
			features: readBack.bundle.features.map((f) => ({ ...f, pinned: [], summary: "Synced summary" })),
		};
		await store.importBundle(strippedBundle, { actor: "sync-user", force: true });
		const merged = (await store.getFeature("billing"))!;
		assert.equal(merged.summary, "Synced summary");
		assert.equal(merged.pinned.length, 1);

		// validateBundle detects dangling refs as warnings and duplicate slugs as errors
		writeFileSync(join(bundleDir, "features", "dup.md"), serializeFeatureMarkdown({ ...merged, slug: "billing" }));
		const bad = await readLocalBundle(bundleDir);
		assert.ok(bad.errors.some((e) => e.includes("does not match frontmatter slug")));
		const v = validateBundle({
			version: 1,
			features: [{ ...merged, dependsOn: ["missing-slug"] }, { ...merged }],
			glossary: [],
		});
		assert.ok(v.errors.some((e) => e.includes("duplicate feature slug")));
		assert.ok(v.warnings.some((w) => w.includes("missing-slug")));
	});

	it("preserves sibling repos on non-editor upserts, protects locked repoNotes, journals verified/mechanical writes, and scopes bundle/glossary reverts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-atlas-h2h3-"));
		const bundleDir = join(dir, "bundle");
		after(() => rmSync(dir, { recursive: true, force: true }));
		const store = new AtlasStore(dir);

		// H3: Single-repo MCP/sync upsert preserves sibling repo slice unless removeRepos/replaceRepos is given
		await store.upsertFeature(
			{
				slug: "checkout",
				title: "Checkout",
				summary: "Cross-repo checkout.",
				repos: {
					"acme/api": { paths: ["src/api.ts"], notes: "Initial api notes", verifiedSha: "a1" },
					"acme/web": { paths: ["src/web.tsx"], notes: "Initial web notes", verifiedSha: "w1" },
				},
				body: "Body v1",
			},
			{ source: "sync", actor: "alice" },
		);
		const afterApiOnly = await store.upsertFeature(
			{
				slug: "checkout",
				title: "Checkout v2",
				summary: "Updated checkout.",
				repos: { "acme/api": { paths: ["src/api.ts"], verifiedSha: "a2" } },
				body: "Body v2",
			},
			{ source: "mcp", actor: "bob" },
		);
		assert.ok(afterApiOnly.repos["acme/web"], "sibling repo slice must be preserved by default");

		// M8: applyCorrection locks repoNotes against subsequent editor overwrite
		const locked = await store.applyCorrection(
			{ slug: "checkout", repo: "acme/api", repoNotes: "Human-locked API invariant" },
			"alice",
		);
		assert.equal(locked.repos["acme/api"]?.notesLocked, true);
		const afterEditor = await store.upsertFeature(
			{
				slug: "checkout",
				repos: { "acme/api": { paths: ["src/api.ts"], notes: "LLM attempted overwrite" } },
			},
			{ source: "editor", actor: "bumblebee-atlas-editor", restrictRepo: "acme/api" },
		);
		assert.equal(afterEditor.repos["acme/api"]?.notes, "Human-locked API invariant");

		// M7: markVerified bumps revision and appends journal entry
		const revBeforeVerify = afterEditor.revision;
		await store.markVerified(["checkout"], "acme/api", "a3");
		const afterVerify = (await store.getFeature("checkout"))!;
		assert.equal(afterVerify.revision, revBeforeVerify + 1);
		assert.equal((await store.listJournal(1))[0]?.action, "mark_verified");

		// Explicit removeRepos drops only named repo
		const afterRemove = await store.upsertFeature(
			{ slug: "checkout", repos: {} },
			{ source: "mcp", actor: "alice", removeRepos: ["acme/web"] },
		);
		assert.equal(afterRemove.repos["acme/web"], undefined);
		assert.ok(afterRemove.repos["acme/api"]);

		// H2 + Low: importBundle revert only touches entries touched by the import & checks conflicts unless force=true
		await store.upsertFeature(
			{
				slug: "auth",
				title: "Auth",
				summary: "Original auth",
				repos: { "acme/api": { paths: ["src/auth.ts"], verifiedSha: "s0" } },
				body: "Auth v1",
			},
			{ source: "sync", actor: "alice" },
		);
		const curAuth = (await store.getFeature("auth"))!;
		await store.importBundle(
			{
				version: 1,
				features: [{ ...curAuth, summary: "Auth from import J" }],
				glossary: [
					{
						term: "TermOne",
						aliases: [],
						meaning: "Original M1",
						features: ["auth"],
						refs: [],
						pinned: false,
						updatedAt: "",
					},
				],
			},
			{ actor: "importer" },
		);
		const importEntry = (await store.listJournal(5)).find((e) => e.action === "import_bundle")!;
		assert.ok(importEntry);

		// Subsequent edits after J: modify auth again, create brand-new feature "notifications", add unrelated glossary "TermTwo"
		await store.upsertFeature(
			{
				slug: "auth",
				title: "Auth",
				summary: "Post-import auth edit",
				repos: { "acme/api": { paths: ["src/auth.ts"], verifiedSha: "s1" } },
				body: "Auth v2",
			},
			{ source: "mcp", actor: "carol" },
		);
		await store.upsertFeature(
			{
				slug: "notifications",
				title: "Notifications",
				summary: "Created after import J",
				repos: { "acme/api": { paths: ["src/notify.ts"], verifiedSha: "s1" } },
				body: "Notify",
			},
			{ source: "mcp", actor: "carol" },
		);
		await store.upsertGlossary(
			[{ term: "TermTwo", aliases: [], meaning: "Added later", features: [], refs: [], pinned: false }],
			{ source: "mcp", actor: "carol" },
		);

		// Inject a torn NDJSON line to confirm revertJournalEntry tolerates corrupt lines
		appendFileSync(store.journalPath, '{"broken_json":\n', "utf8");

		// Strict revert fails with RevisionConflictError because auth was edited after import J
		await assert.rejects(() => store.revertJournalEntry(importEntry.id, "alice"), RevisionConflictError);

		// Forced revert rolls back ONLY auth + TermOne, keeping post-import "notifications" & "TermTwo" intact!
		await store.revertJournalEntry(importEntry.id, "alice", { force: true });
		assert.equal((await store.getFeature("auth"))?.summary, "Original auth");
		assert.equal((await store.getFeature("notifications"))?.summary, "Created after import J");
		const termsAfterRevert = await store.getGlossary();
		assert.equal(
			termsAfterRevert.some((g) => g.term === "TermOne"),
			false,
		);
		assert.equal(
			termsAfterRevert.some((g) => g.term === "TermTwo"),
			true,
		);

		// Scoped glossary conflict detection + explicitRevisions tracking in bundle read
		await store.upsertGlossary(
			[{ term: "TermTwo", aliases: [], meaning: "Modified M2", features: [], refs: [], pinned: false }],
			{ source: "mcp", actor: "bob" },
		);
		const glossEntry = (await store.listJournal(5)).find((e) => e.target === "glossary")!;
		await store.upsertGlossary(
			[{ term: "TermTwo", aliases: [], meaning: "Modified M3", features: [], refs: [], pinned: false }],
			{ source: "mcp", actor: "bob" },
		);
		await assert.rejects(() => store.revertJournalEntry(glossEntry.id, "alice"), RevertConflictError);

		await writeLocalBundle(bundleDir, {
			version: 1,
			features: [(await store.getFeature("notifications"))!],
			glossary: [],
		});
		writeFileSync(
			join(bundleDir, "features", "brand-new.md"),
			[
				"---",
				"slug: brand-new",
				"title: Brand New",
				"summary: Authored without revision.",
				"repos:",
				"  acme/api:",
				"    paths: [src/new.ts]",
				"---",
				"",
				"Details",
			].join("\n"),
		);
		const bundleRead = await readLocalBundle(bundleDir);
		assert.equal(bundleRead.explicitRevisions.notifications, 1);
		assert.equal(bundleRead.explicitRevisions["brand-new"], 0);
	});
});
