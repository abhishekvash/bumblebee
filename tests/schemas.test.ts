import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { parseClientFrame, parseServerFrame } from "../src/admin/login.ts";
import { callAdmin, serveAdmin } from "../src/admin/socket.ts";
import { ensureTaskConversation, parseSubagentDone } from "../src/agents/subagent.ts";
import type { AnyRuntime } from "../src/durable/util.ts";
import { parseConsolidateNote } from "../src/review/consolidate.ts";
import { parseHuntNote } from "../src/review/hunt.ts";
import { parseOcrEnvelope, parseOcrPreview, parseOcrSessions } from "../src/review/ocr-review.ts";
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

describe("OCR output schemas (null tolerance + per-item resilience)", () => {
	it("parseOcrSessions tolerates null end_time and skips malformed elements", () => {
		const sessions = parseOcrSessions([
			{
				session_id: "s1",
				diff_from: "a",
				diff_to: "b",
				model: "gpt-6.2-sol",
				completed_files: 3,
				end_time: null,
				aborted: null,
			},
			{ not_a_session: true },
			null,
		]);
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]?.session_id, "s1");
	});

	it("parseOcrEnvelope tolerates null summary/status and filters bad comments individually", () => {
		const env = parseOcrEnvelope({
			status: null,
			summary: { total_tokens: null },
			comments: [
				{ path: "src/a.ts", start_line: 5, content: "Null dereference.", severity: null, category: null },
				{ path: "../escape.ts", start_line: 1, content: "bad path" },
				"not-an-object",
			],
		});
		assert.ok(env);
		assert.equal(env.comments.length, 1);
		assert.equal(env.comments[0]?.path, "src/a.ts");
	});

	it("parseOcrPreview skips malformed entries without dropping valid files", () => {
		const pv = parseOcrPreview({
			files: [
				{ path: "src/a.ts", will_review: true, exclude_reason: null },
				{ path: "dist/bundle.js", will_review: false, exclude_reason: "default_path" },
				{ path: 123, will_review: true },
				null,
			],
		});
		assert.deepEqual(pv, {
			"src/a.ts": { willReview: true },
			"dist/bundle.js": { willReview: false, reason: "default_path" },
		});
	});
});

describe("subagent memos & stage note parsers", () => {
	it("distinguishes missing submission from schema drift in hunt, verify, and consolidate", () => {
		assert.deepEqual(parseHuntNote(undefined), { ok: false, missing: true, error: "ended without submit_hunt" });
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

	it("parseSubagentDone returns undefined on absent memo and throws on corrupt stored memo", () => {
		assert.equal(parseSubagentDone(undefined), undefined);
		assert.throws(() => parseSubagentDone({ status: "done", findings: "corrupt" }), /corrupt subagent result memo/);
		const ok = parseSubagentDone({
			status: "done",
			findings: [],
			model: { provider: "anthropic", modelId: "claude-opus-5-5" },
			fallback: false,
			usage: { tokens: 10, usd: 0.01 },
			reported: true,
			notes: [],
			calls: 1,
			reads: [],
			conversationId: 42,
		});
		assert.equal(ok?.conversationId, 42);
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

describe("admin socket & login framing validation", () => {
	it("validates admin method results over unix socket and rejects invalid result payloads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bb-adm-test-"));
		const sock = join(dir, "admin.sock");
		let badMode = false;
		const server = serveAdmin(sock, {
			status: async () => ({
				paused: false,
				scheduling: "running",
				liveTasks: {},
				providers: [{ id: "anthropic", configured: true }],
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
		assert.equal(st.providers[0]?.id, "anthropic");

		const ok = await callAdmin(sock, "refresh-osv");
		assert.deepEqual(ok, { ok: true, detail: "refreshed" });

		badMode = true;
		await assert.rejects(() => callAdmin(sock, "refresh-osv"), /invalid result payload/);
	});

	it("parses login client and server frames into discriminated unions", () => {
		const auth = parseServerFrame({ type: "event", event: { type: "auth_url", url: "https://example.com" } });
		assert.equal(auth.success, true);
		if (auth.success && auth.data.type === "event") {
			assert.equal(auth.data.event.type, "auth_url");
		}

		const sel = parseServerFrame({
			type: "prompt",
			id: "1",
			prompt: { type: "select", message: "Pick", options: [{ id: "a", label: "A" }] },
		});
		assert.equal(sel.success, true);
		if (sel.success && sel.data.type === "prompt") {
			assert.equal(sel.data.prompt.type, "select");
		}

		assert.equal(parseClientFrame({ type: "start", provider: "openai-codex" }).success, true);
		assert.equal(parseServerFrame({ type: "unknown_frame" }).success, false);
	});
});
