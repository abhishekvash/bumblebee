import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { callAdmin, serveAdmin } from "../src/admin/socket.ts";
import type { AnyRuntime } from "../src/durable/util.ts";
import { ensureTaskConversation } from "../src/harnesses/pi-adapter.ts";
import { parseConsolidateNote } from "../src/review/consolidate.ts";
import { parseHuntNote } from "../src/review/hunt.ts";
import { parseVerifyNote } from "../src/review/verify.ts";
import { parseActionlintOutput, parseZizmorOutput } from "../src/scanners/advisory.ts";
import { parseBetterleaksReport } from "../src/scanners/betterleaks.ts";
import { parseOpengrepReport } from "../src/scanners/opengrep.ts";
import { parseOsvOutput } from "../src/scanners/osv.ts";

describe("scanner & tool output schemas (null tolerance + rejection)", () => {
	it("osv tolerates Go null fields and arbitrary database_specific, rejects empty group ids", () => {
		const valid = parseOsvOutput({
			results: [
				{
					source: { path: "package-lock.json" },
					packages: [
						{
							package: { name: "lodash", version: "4.17.20", ecosystem: "npm" },
							vulnerabilities: [
								{
									id: "GHSA-1234",
									aliases: null,
									summary: null,
									database_specific: { severity: { nested: 123 } },
								},
							],
							groups: [{ ids: ["GHSA-1234"], aliases: null, max_severity: null }],
						},
					],
				},
				{ source: { path: "empty.lock" }, packages: null },
			],
		});
		assert.ok(valid);
		assert.equal(valid.results?.length, 2);

		const badGroup = parseOsvOutput({
			results: [
				{
					source: { path: "package-lock.json" },
					packages: [
						{
							package: { name: "x", version: "1.0.0", ecosystem: "npm" },
							groups: [{ ids: [] }],
						},
					],
				},
			],
		});
		assert.equal(badGroup, undefined);
	});

	it("betterleaks tolerates Go null StartColumn/Attributes and rejects missing RuleID", () => {
		const ok = parseBetterleaksReport([
			{
				RuleID: "github-pat",
				Description: "GitHub PAT",
				File: "src/a.ts",
				StartLine: 3,
				EndLine: 3,
				StartColumn: null,
				Commit: "abc123",
				Fingerprint: "fp1",
				Attributes: null,
			},
		]);
		assert.equal(ok?.length, 1);
		assert.equal(parseBetterleaksReport([{ File: "a.ts" }]), undefined);
	});

	it("opengrep, zizmor, and actionlint tolerate nullable optional fields", () => {
		const og = parseOpengrepReport({
			results: [
				{
					check_id: "bumblebee.blocking.sql",
					path: "src/db.ts",
					start: { line: 10, offset: null },
					end: { line: 10, offset: null },
					extra: { message: "bad", severity: "ERROR", lines: null, metadata: null },
				},
			],
			errors: [{ level: null, path: null, message: null, type: ["PartialParsing"] }],
		});
		assert.equal(og?.results.length, 1);

		const ziz = parseZizmorOutput([
			{
				ident: "unpinned-uses",
				desc: "Unpinned action",
				url: null,
				determinations: { severity: "High", confidence: "High" },
				locations: [
					{
						symbolic: {
							key: { Local: { given_path: ".github/workflows/ci.yml", verbatim_path: null } },
							annotation: null,
						},
						concrete: { location: { start_point: { row: 12 }, end_point: { row: 12 } } },
					},
				],
			},
		]);
		assert.equal(ziz?.length, 1);

		const al = parseActionlintOutput([
			{ message: "unknown property", filepath: ".github/workflows/ci.yml", line: 4, kind: "syntax-check" },
		]);
		assert.equal(al?.length, 1);
	});
});

describe("subagent memos & stage note parsers", () => {
	it("distinguishes missing submission from schema drift in hunt, verify, and consolidate", () => {
		const missHunt = parseHuntNote(undefined);
		assert.equal(missHunt.ok, false);
		if (!missHunt.ok) assert.equal(missHunt.missing, true);
		const badHunt = parseHuntNote({ ledger: "wrong" });
		assert.equal(badHunt.ok, false);
		if (!badHunt.ok) assert.equal(badHunt.missing, false);

		assert.equal(parseVerifyNote(undefined).ok, false);
		const badVerify = parseVerifyNote({ checks: [{ id: "nope" }] });
		assert.equal(badVerify.ok, false);
		if (!badVerify.ok) assert.equal(badVerify.missing, false);

		assert.equal(parseConsolidateNote(undefined).ok, false);
		const badCons = parseConsolidateNote({ groups: [{ ids: "bad" }] });
		assert.equal(badCons.ok, false);
		if (!badCons.ok) assert.equal(badCons.missing, false);
	});

	it("ensureTaskConversation returns the durable memo winner when racing", async () => {
		let writes = 0;
		const fakeRuntime = {
			taskId: 1 as TaskId,
			memo: async (_key: string, valOrCtx?: unknown) => {
				// first read returns undefined (absent); write returns the winner id 77
				if (valOrCtx === ctx) return undefined;
				writes++;
				return 77;
			},
			commit: async (fn: (tx: unknown) => Promise<unknown>) => {
				const fakeTx = {
					createConversation: async () => ({ id: 99 as ConversationId }),
					doc: async () => ({}),
				};
				return fn(fakeTx);
			},
		} as unknown as AnyRuntime;

		const winner = await ensureTaskConversation(
			fakeRuntime,
			"k",
			{
				model: { provider: "anthropic", modelId: "claude-opus-5-5" },
				thinkingLevel: "medium",
				extensions: [],
				instructions: "hi",
				cwd: "/tmp",
				maxTurns: 1,
			},
			ctx,
		);
		assert.equal(writes, 1);
		assert.equal(winner, 77);
	});
});

describe("admin socket validation", () => {
	it("validates admin method results over unix socket and rejects invalid result payloads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-adm-test-"));
		const sock = join(dir, "admin.sock");
		let badMode = false;
		const server = serveAdmin(sock, {
			status: async () => ({
				paused: false,
				scheduling: "running",
				liveTasks: {},
				providers: [{ id: "claude-code", configured: true }],
				admission: {},
			}),
			"refresh-osv": async () =>
				badMode ? ({ bogus: true } as unknown as { ok: boolean; detail: string }) : { ok: true, detail: "refreshed" },
			reconcile: async () => ({ synced: 1, failed: [] }),
		});
		after(() => {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		});

		const st = await callAdmin(sock, "status");
		assert.equal(st.paused, false);
		assert.equal(st.providers[0]?.id, "claude-code");

		const ok = await callAdmin(sock, "refresh-osv");
		assert.deepEqual(ok, { ok: true, detail: "refreshed" });

		badMode = true;
		await assert.rejects(() => callAdmin(sock, "refresh-osv"), /invalid result payload/);
	});
});
