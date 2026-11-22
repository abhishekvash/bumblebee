import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createAtlasHttpApp } from "../src/atlas/mcp.ts";
import { AtlasQueryService } from "../src/atlas/query.ts";
import { AtlasStore } from "../src/atlas/store.ts";
import { ATLAS_DEFAULTS } from "../src/config/constants.ts";
import { saveDefaultGraph } from "../src/index/imports.ts";

type JsonRpcOk = { jsonrpc: "2.0"; id: string | number | null; result: unknown };
type JsonRpcErr = {
	jsonrpc: "2.0";
	id: string | number | null;
	error: { code: number; message: string; data?: unknown };
};

async function rpc(
	app: ReturnType<typeof createAtlasHttpApp>,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: JsonRpcOk | JsonRpcErr | null }> {
	const res = await app.request("/mcp", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	return {
		status: res.status,
		headers: res.headers,
		json: text ? (JSON.parse(text) as JsonRpcOk | JsonRpcErr) : null,
	};
}

describe("atlas/mcp HTTP + JSON-RPC + bundle/journal API", () => {
	it("enforces HTTP/Origin/Content-Type/size guards, handshakes, all 12 tools, resources, and bundle sync/revert", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-atlas-mcp-"));
		after(() => rmSync(dir, { recursive: true, force: true }));

		const store = new AtlasStore(dir);
		let paused = false;
		const optedOutRepos = new Set(["acme/secret"]);
		const refreshedRepos: string[] = [];

		await saveDefaultGraph(
			"acme/api",
			{
				sha: "sha-head",
				imports: {
					"src/routes/pay.ts": ["src/billing/refund.ts"],
				},
				importedBy: {
					"src/billing/refund.ts": ["src/routes/pay.ts"],
				},
			},
			dir,
		);

		const query = new AtlasQueryService(store, {
			atlasDir: dir,
			isRepoOptedOut: async (repo) => optedOutRepos.has(repo),
		});

		const app = createAtlasHttpApp({
			store,
			query,
			allowedOrigins: ["http://localhost:8008", "https://atlas.internal"],
			allowedHosts: ["custom-tailnet.ts.net"],
			userHeader: "X-Tailscale-User-Login",
			isPaused: () => paused,
			isRepoOptedOut: async (repo) => optedOutRepos.has(repo),
			checkRepoSha: async (_repo, sha) => {
				if (sha === "sha-orphan") return { known: true, reachable: false, behindCursor: false };
				if (sha === "sha-behind") return { known: true, reachable: true, behindCursor: true };
				return { known: true, reachable: true, behindCursor: false };
			},
			triggerRefresh: async (repo) => {
				refreshedRepos.push(repo);
				return { queued: true };
			},
		});

		// ── 1. HTTP transport & security guards ─────────────────────────────
		assert.equal((await app.request("/mcp", { method: "GET" })).status, 405);
		assert.equal((await app.request("/mcp", { method: "DELETE" })).status, 405);

		const wrongCt = await app.request("/mcp", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
		});
		assert.equal(wrongCt.status, 415);

		const badOrigin = await rpc(app, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" });
		assert.equal(badOrigin.status, 403);

		const badOriginGet = await app.request("/atlas/bundle", {
			method: "GET",
			headers: { origin: "https://evil.example" },
		});
		assert.equal(badOriginGet.status, 403);

		for (const getPath of ["/healthz", "/atlas/bundle", "/atlas/journal"]) {
			const rebindGet = await app.request(getPath, {
				method: "GET",
				headers: { host: "evil-rebind.example:8008" },
			});
			assert.equal(rebindGet.status, 403, `GET ${getPath} must reject DNS-rebound Host`);
		}

		const customHostHealth = await app.request("/healthz", {
			method: "GET",
			headers: { host: "custom-tailnet.ts.net:8008" },
		});
		assert.equal(customHostHealth.status, 200);

		const rebindPost = await rpc(app, { jsonrpc: "2.0", id: 1, method: "ping" }, { host: "evil-rebind.example:8008" });
		assert.equal(rebindPost.status, 403);

		const pingDefaultProto = await rpc(app, { jsonrpc: "2.0", id: 1, method: "ping" });
		assert.equal(pingDefaultProto.headers.get("mcp-protocol-version"), "2025-03-26");

		const goodOrigin = await rpc(app, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "http://localhost:8008" });
		assert.equal(goodOrigin.status, 200);

		const oversized = await app.request("/mcp", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 99,
				method: "ping",
				params: { pad: "x".repeat(ATLAS_DEFAULTS.mcpBodyMaxBytes + 64) },
			}),
		});
		assert.equal(oversized.status, 413);

		const batchRes = await rpc(app, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
		assert.equal(batchRes.status, 400);
		assert.ok(batchRes.json && "error" in batchRes.json);
		assert.equal(batchRes.json.error.code, -32600);

		// ── 2. Dual MCP handshakes, protocol headers, notifications, ping ──
		const init25 = await rpc(app, {
			jsonrpc: "2.0",
			id: "init-1",
			method: "initialize",
			params: { protocolVersion: "2025-11-25" },
		});
		assert.equal(init25.status, 200);
		assert.equal(init25.headers.get("mcp-protocol-version"), "2025-11-25");
		assert.ok(init25.json && "result" in init25.json);
		assert.equal((init25.json.result as { protocolVersion: string }).protocolVersion, "2025-11-25");

		const discover26 = await rpc(app, {
			jsonrpc: "2.0",
			id: "disc-1",
			method: "server/discover",
			params: {},
		});
		assert.equal(discover26.status, 200);
		assert.equal(discover26.headers.get("mcp-protocol-version"), "2026-07-28");
		assert.ok(discover26.json && "result" in discover26.json);
		assert.equal((discover26.json.result as { protocolVersion: string }).protocolVersion, "2026-07-28");

		const badProtoHdr = await rpc(
			app,
			{ jsonrpc: "2.0", id: 2, method: "ping" },
			{ "mcp-protocol-version": "1999-01-01" },
		);
		assert.equal(badProtoHdr.status, 400);
		assert.ok(badProtoHdr.json && "error" in badProtoHdr.json);
		assert.equal(badProtoHdr.json.error.code, -32602);

		const mismatchProto = await rpc(
			app,
			{
				jsonrpc: "2.0",
				id: 3,
				method: "ping",
				params: { _meta: { protocolVersion: "2025-03-26" } },
			},
			{ "mcp-protocol-version": "2025-11-25" },
		);
		assert.equal(mismatchProto.status, 400);

		const notif = await rpc(app, { jsonrpc: "2.0", method: "notifications/initialized" });
		assert.equal(notif.status, 202);
		assert.equal(notif.json, null);

		const pingRes = await rpc(app, { jsonrpc: "2.0", id: 4, method: "ping" });
		assert.equal(pingRes.status, 200);
		assert.deepEqual(pingRes.json && "result" in pingRes.json ? pingRes.json.result : null, {});

		// ── 3. tools/list: all 12 tools, no $schema, defaults not required ──
		const listToolsRes = await rpc(app, { jsonrpc: "2.0", id: 5, method: "tools/list" });
		assert.ok(listToolsRes.json && "result" in listToolsRes.json);
		const listedTools = (
			listToolsRes.json.result as {
				tools: { name: string; inputSchema: { $schema?: unknown; required?: string[] } }[];
			}
		).tools;
		assert.equal(listedTools.length, 12);
		for (const t of listedTools) {
			assert.equal(t.inputSchema.$schema, undefined, `${t.name} must omit $schema`);
		}
		const searchTool = listedTools.find((t) => t.name === "atlas_search");
		assert.ok(searchTool);
		assert.ok(!searchTool.inputSchema.required?.includes("limit"));
		assert.ok(searchTool.inputSchema.required?.includes("query"));

		const upsertTool = listedTools.find((t) => t.name === "atlas_upsert_feature");
		assert.ok(upsertTool);
		assert.ok(!upsertTool.inputSchema.required?.includes("kind"));

		// Unknown method/tool & invalid params
		const unknownTool = await rpc(app, {
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "atlas_nope", arguments: {} },
		});
		assert.ok(unknownTool.json && "error" in unknownTool.json);
		assert.equal(unknownTool.json.error.code, -32602);

		const badToolParams = await rpc(app, {
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: { name: "atlas_get", arguments: { slug: "INVALID SLUG!" } },
		});
		assert.ok(badToolParams.json && "error" in badToolParams.json);
		assert.equal(badToolParams.json.error.code, -32602);

		// Domain error inside tool returns isError: true
		const missingFeature = await rpc(app, {
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: { name: "atlas_get", arguments: { slug: "does-not-exist" } },
		});
		assert.ok(missingFeature.json && "result" in missingFeature.json);
		assert.equal((missingFeature.json.result as { isError?: boolean }).isError, true);

		// ── 4. Exercise all 12 tools + userHeader priority + SHA checks ─────
		const upsertRes = await rpc(
			app,
			{
				jsonrpc: "2.0",
				id: 9,
				method: "tools/call",
				params: {
					name: "atlas_upsert_feature",
					arguments: {
						slug: "refunds",
						title: "Refunds",
						summary: "Processes full and partial payment refunds.",
						kind: "product",
						tags: ["billing"],
						repos: {
							"acme/api": {
								paths: ["src/billing/refund.ts"],
								symbols: ["issueRefund"],
								notes: "Enforces captured cap.",
								verifiedSha: "sha-behind",
							},
						},
						body: "Refund flow details.",
						author: "spoofed-author",
					},
				},
			},
			{ "X-Tailscale-User-Login": "alice@example.com" },
		);
		assert.ok(upsertRes.json && "result" in upsertRes.json);
		const upsertText = (upsertRes.json.result as { content: { text: string }[] }).content[0]?.text ?? "";
		const upsertParsed = JSON.parse(upsertText) as { ok: boolean; revision: number; notes: string[] };
		assert.equal(upsertParsed.ok, true);
		assert.equal(upsertParsed.revision, 1);
		assert.ok(upsertParsed.notes.some((n) => n.includes("behind default cursor")));
		assert.ok(refreshedRepos.includes("acme/api"));

		// Verify passive proxy identity header took precedence over spoofed args.author
		const jAfterUpsert = await store.listJournal(1);
		assert.equal(jAfterUpsert[0]?.actor, "alice@example.com");

		// Unreachable SHA marks slice stale
		const orphanUpsert = await rpc(app, {
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "atlas_upsert_feature",
				arguments: {
					slug: "orphan-check",
					title: "Orphan Check",
					summary: "Checks unreachable SHA handling.",
					repos: {
						"acme/api": { paths: ["src/other.ts"], verifiedSha: "sha-orphan" },
					},
					body: "Body",
				},
			},
		});
		assert.ok(orphanUpsert.json && "result" in orphanUpsert.json);
		const orphanParsed = JSON.parse(
			(orphanUpsert.json.result as { content: { text: string }[] }).content[0]?.text ?? "{}",
		) as { notes: string[] };
		assert.ok(orphanParsed.notes.some((n) => n.includes("not on default branch")));
		assert.equal((await store.getFeature("orphan-check"))?.repos["acme/api"]?.stale, true);

		// Opted-out repo rejected via tools/call
		const optedOutCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: {
				name: "atlas_upsert_feature",
				arguments: {
					slug: "secret-page",
					title: "Secret",
					summary: "Secret",
					repos: { "acme/secret": { paths: ["src/secret.ts"] } },
					body: "Secret",
				},
			},
		});
		assert.ok(optedOutCall.json && "result" in optedOutCall.json);
		assert.equal((optedOutCall.json.result as { isError?: boolean }).isError, true);

		// atlas_upsert_glossary
		const gUpsert = await rpc(app, {
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: {
				name: "atlas_upsert_glossary",
				arguments: {
					upsert: [
						{
							term: "Chargeback Hold",
							aliases: ["Dispute Hold"],
							meaning: "Locks available balance while dispute is open.",
							features: ["refunds"],
							refs: [{ repo: "acme/api", path: "src/billing/refund.ts" }],
						},
					],
				},
			},
		});
		assert.ok(gUpsert.json && "result" in gUpsert.json);
		assert.equal((gUpsert.json.result as { isError?: boolean }).isError, undefined);

		// atlas_list
		const listCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 13,
			method: "tools/call",
			params: { name: "atlas_list", arguments: { repo: "acme/api" } },
		});
		assert.ok(listCall.json && "result" in listCall.json);
		assert.match((listCall.json.result as { content: { text: string }[] }).content[0]?.text ?? "", /refunds/);

		// atlas_get
		const getCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 14,
			method: "tools/call",
			params: { name: "atlas_get", arguments: { slug: "refunds" } },
		});
		assert.match(
			(getCall.json && "result" in getCall.json
				? (getCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/issueRefund/,
		);

		// atlas_search
		const searchCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 15,
			method: "tools/call",
			params: { name: "atlas_search", arguments: { query: "Chargeback refund" } },
		});
		const searchOut =
			(searchCall.json && "result" in searchCall.json
				? (searchCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "";
		assert.match(searchOut, /Chargeback Hold/);
		assert.match(searchOut, /refunds/);

		// atlas_for_paths
		const forPathsCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 16,
			method: "tools/call",
			params: {
				name: "atlas_for_paths",
				arguments: { repo: "acme/api", paths: ["src/billing/refund.ts"] },
			},
		});
		assert.match(
			(forPathsCall.json && "result" in forPathsCall.json
				? (forPathsCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/src\/routes\/pay\.ts/,
		);

		// atlas_blast_radius
		const blastCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 17,
			method: "tools/call",
			params: {
				name: "atlas_blast_radius",
				arguments: { repo: "acme/api", paths: ["src/billing/refund.ts"], depth: 2 },
			},
		});
		assert.match(
			(blastCall.json && "result" in blastCall.json
				? (blastCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/src\/routes\/pay\.ts/,
		);

		// atlas_glossary
		const glossaryCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 18,
			method: "tools/call",
			params: { name: "atlas_glossary", arguments: { query: "Chargeback" } },
		});
		assert.match(
			(glossaryCall.json && "result" in glossaryCall.json
				? (glossaryCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/Dispute Hold/,
		);

		// atlas_pin_note & atlas_unpin_note
		const pinCall = await rpc(
			app,
			{
				jsonrpc: "2.0",
				id: 19,
				method: "tools/call",
				params: { name: "atlas_pin_note", arguments: { slug: "refunds", note: "Never refund twice" } },
			},
			{ "X-Tailscale-User-Login": "bob@example.com" },
		);
		const pinPayload = JSON.parse(
			(pinCall.json && "result" in pinCall.json
				? (pinCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "{}") ?? "{}",
		) as { pin: { id: string; author: string } };
		assert.equal(pinPayload.pin.author, "bob@example.com");

		const unpinCall = await rpc(app, {
			jsonrpc: "2.0",
			id: 20,
			method: "tools/call",
			params: { name: "atlas_unpin_note", arguments: { slug: "refunds", pinId: pinPayload.pin.id } },
		});
		assert.match(
			(unpinCall.json && "result" in unpinCall.json
				? (unpinCall.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/"removed": true/,
		);

		// atlas_correct (feature & glossary)
		const correctFeature = await rpc(app, {
			jsonrpc: "2.0",
			id: 21,
			method: "tools/call",
			params: {
				name: "atlas_correct",
				arguments: {
					target: "feature",
					slug: "refunds",
					summary: "Human-locked refund summary.",
					repo: "acme/api",
					repoNotes: "Verified manually.",
				},
			},
		});
		assert.match(
			(correctFeature.json && "result" in correctFeature.json
				? (correctFeature.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/"summary"/,
		);

		const correctGlossary = await rpc(app, {
			jsonrpc: "2.0",
			id: 22,
			method: "tools/call",
			params: {
				name: "atlas_correct",
				arguments: {
					target: "glossary",
					glossaryEntry: {
						term: "Ledger Lock",
						meaning: "Prevents concurrent debits.",
					},
				},
			},
		});
		assert.match(
			(correctGlossary.json && "result" in correctGlossary.json
				? (correctGlossary.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/"ok": true/,
		);

		// atlas_refresh (active vs BB_PAUSED)
		const refreshOk = await rpc(app, {
			jsonrpc: "2.0",
			id: 23,
			method: "tools/call",
			params: { name: "atlas_refresh", arguments: { slug: "refunds" } },
		});
		assert.match(
			(refreshOk.json && "result" in refreshOk.json
				? (refreshOk.json.result as { content: { text: string }[] }).content[0]?.text
				: "") ?? "",
			/"queued": true/,
		);

		paused = true;
		const refreshPaused = await rpc(app, {
			jsonrpc: "2.0",
			id: 24,
			method: "tools/call",
			params: { name: "atlas_refresh", arguments: { repo: "acme/api" } },
		});
		assert.ok(refreshPaused.json && "result" in refreshPaused.json);
		assert.equal((refreshPaused.json.result as { isError?: boolean }).isError, true);
		assert.match((refreshPaused.json.result as { content: { text: string }[] }).content[0]?.text ?? "", /BB_PAUSED=1/);
		paused = false;

		// ── 5. resources/list & resources/read ──────────────────────────────
		await store.addSuggestions([
			{
				repo: "acme/api",
				suggestedSlug: "payouts",
				title: "Payouts",
				summary: "Seller payouts",
				paths: ["src/payouts/"],
				reason: "New subsystem",
				sha: "sha-head",
			},
		]);

		const resList = await rpc(app, { jsonrpc: "2.0", id: 25, method: "resources/list" });
		assert.ok(resList.json && "result" in resList.json);
		const uris = (resList.json.result as { resources: { uri: string }[] }).resources.map((r) => r.uri);
		assert.ok(uris.includes("atlas://index"));
		assert.ok(uris.includes("atlas://glossary"));
		assert.ok(uris.includes("atlas://suggestions"));
		assert.ok(uris.includes("atlas://features/refunds"));

		for (const uri of ["atlas://index", "atlas://glossary", "atlas://suggestions", "atlas://features/refunds"]) {
			const rr = await rpc(app, {
				jsonrpc: "2.0",
				id: `read-${uri}`,
				method: "resources/read",
				params: { uri },
			});
			assert.ok(rr.json && "result" in rr.json, `failed to read ${uri}`);
			const contents = (rr.json.result as { contents: { uri: string; text: string }[] }).contents;
			assert.equal(contents[0]?.uri, uri);
			assert.ok(contents[0]?.text.length);
		}

		// ── 6. /healthz, /atlas/bundle, /atlas/journal, /atlas/revert ────────
		const healthRes = await app.request("/healthz");
		assert.equal(healthRes.status, 200);
		const healthJson = (await healthRes.json()) as { ok: boolean; features: number; glossary: number };
		assert.equal(healthJson.ok, true);
		assert.ok(healthJson.features >= 2);
		assert.ok(healthJson.glossary >= 2);

		const getBundleRes = await app.request("/atlas/bundle");
		assert.equal(getBundleRes.status, 200);
		const downloadedBundle = (await getBundleRes.json()) as {
			version: 1;
			features: { slug: string; revision: number }[];
			glossary: unknown[];
		};
		assert.equal(downloadedBundle.version, 1);

		// Pin a note so we also verify bundle POST preserves server pins by default
		await store.pinNote("refunds", { text: "Server-side pin preserved across push", author: "carol" });
		const latestRefunds = await store.getFeature("refunds");
		assert.ok(latestRefunds);

		// Revision conflict returns 409
		const conflictPush = await app.request("/atlas/bundle", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				bundle: {
					version: 1,
					features: [
						{
							...latestRefunds,
							summary: "Stale client summary",
						},
					],
					glossary: [],
				},
				expectedRevisions: { refunds: 1 },
			}),
		});
		assert.equal(conflictPush.status, 409);

		// Force push succeeds and preserves existing server pin when replacePins is omitted
		const forcePush = await app.request("/atlas/bundle", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				bundle: {
					version: 1,
					features: [
						{
							...latestRefunds,
							summary: "Updated via bundle push",
							pinned: [],
						},
					],
					glossary: [],
				},
				expectedRevisions: { refunds: 1 },
				force: true,
			}),
		});
		assert.equal(forcePush.status, 200);
		const afterForce = await store.getFeature("refunds");
		assert.equal(afterForce?.summary, "Updated via bundle push");
		assert.ok(afterForce?.pinned.some((p) => p.text === "Server-side pin preserved across push"));

		// Journal + revert
		const journalRes = await app.request("/atlas/journal?limit=5");
		assert.equal(journalRes.status, 200);
		const journalData = (await journalRes.json()) as { entries: { id: string }[] };
		const latestEntryId = journalData.entries[0]?.id;
		assert.ok(latestEntryId);

		const revertRes = await app.request("/atlas/revert", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ entryId: latestEntryId }),
		});
		assert.equal(revertRes.status, 200);
		assert.equal((await store.getFeature("refunds"))?.summary, "Human-locked refund summary.");

		const revertMissing = await app.request("/atlas/revert", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ entryId: "nonexistent-entry-id" }),
		});
		assert.equal(revertMissing.status, 404);

		// H3: pull -> push bundle round-trip preserves slices belonging to opted-out repos!
		await store.upsertFeature(
			{
				slug: "shared-secret",
				title: "Shared Secret Feature",
				summary: "Touches both acme/api and opted-out acme/secret",
				repos: {
					"acme/api": { paths: ["src/api-part.ts"] },
					"acme/secret": { paths: ["src/secret-part.ts"] },
				},
				body: "Shared body",
			},
			{ source: "sync", actor: "alice" },
		);
		const pulled = (await (await app.request("/atlas/bundle")).json()) as {
			version: 1;
			features: { slug: string; repos: Record<string, unknown> }[];
			glossary: unknown[];
		};
		const pulledShared = pulled.features.find((f) => f.slug === "shared-secret")!;
		assert.equal(pulledShared.repos["acme/secret"], undefined, "opted-out slice hidden on GET");

		const pushBack = await app.request("/atlas/bundle", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ bundle: pulled }),
		});
		assert.equal(pushBack.status, 200);
		assert.ok(
			(await store.getFeature("shared-secret"))?.repos["acme/secret"],
			"opted-out repo slice must not be deleted by GET->POST pull/push",
		);

		// H2: /atlas/revert returns 409 when feature was modified after the journal entry, 200 with force=true
		const afterPushJournal = await store.listJournal(3);
		const pushBundleEntry = afterPushJournal.find((j) => j.action === "import_bundle")!;
		await store.applyCorrection({ slug: "shared-secret", summary: "Post-push edit" }, "bob");
		const conflictRevert = await app.request("/atlas/revert", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ entryId: pushBundleEntry.id }),
		});
		assert.equal(conflictRevert.status, 409);
		const forcedRevert = await app.request("/atlas/revert", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ entryId: pushBundleEntry.id, force: true }),
		});
		assert.equal(forcedRevert.status, 200);
	});
});
