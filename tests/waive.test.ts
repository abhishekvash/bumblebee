import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import pino from "pino";
import { loadConfig } from "../src/config/env.ts";
import { fingerprint } from "../src/core/finding.ts";
import { LedgerDoc, PrStateDoc, SlotsDoc } from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { route } from "../src/durable/router.ts";
import type { GitHubPort } from "../src/github/client.ts";
import { computeGate } from "../src/review/gate.ts";
import { setServices } from "../src/runtime.ts";

describe("waiver authorization & gate integration", () => {
	it(
		"refuses PR author and read-only users, accepts maintainer waiver, and unblocks gate",
		{
			timeout: 15_000,
		},
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "bb-waive-test-"));
			const silentLog = pino({ level: "silent" });
			const said: string[] = [];
			const reactions: string[] = [];
			const perms: Record<string, string> = { dev: "write", lead: "maintain", rando: "read" };
			const gh = {
				permission: async (_o: string, _r: string, u: string) => perms[u] ?? "none",
				createIssueComment: async (_o: string, _r: string, _n: number, b: string) => {
					said.push(b);
					return { id: 1 };
				},
				replyToComment: async (_o: string, _r: string, _n: number, _c: number, b: string) => {
					said.push(b);
					return { id: 1 };
				},
				addReaction: async (_o: string, _r: string, _c: number, r: string) => {
					reactions.push(r);
				},
				token: async () => "x",
			} as unknown as GitHubPort;
			const settings = { maxReviews: 1, paused: false, debounceMs: 600_000 };
			setServices({
				config: loadConfig({ BB_DATA_DIR: dir, BB_DEBOUNCE_ALL: "1" }),
				log: silentLog,
				settings,
				botLogin: "bumblebee[bot]",
				github: () => gh,
			} as never);
			const h = await openHarness(new MemoryStorage(), createModels());
			after(async () => {
				await h.close(ctx);
				rmSync(dir, { recursive: true, force: true });
			});
			h.resume();

			const PR = "acme/api#9" as const;
			const snap = {
				installationId: 7,
				pr: PR,
				owner: "acme",
				repo: "api",
				number: 9,
				headSha: "h1",
				baseSha: "b1",
				baseRef: "main",
				author: "dev",
				authorIsBot: false,
				draft: false,
				title: "t",
				body: "",
			};
			await route(h, "o1", { type: "pr", action: "opened", snap }, settings, ctx);
			const FP = "abc123def4567890";
			await h.commit(async (tx) => {
				(await tx.doc(LedgerDoc, PR, null)).entries[FP] = {
					fp: FP,
					origin: "scanner:betterleaks",
					rule: "github-pat",
					path: "a.ts",
					startLine: 1,
					endLine: 1,
					side: "RIGHT",
					severity: "critical",
					title: "Secret",
					deterministic: true,
					blocking: true,
					status: "open",
					firstSeenSha: "h1",
					lastSeenSha: "h1",
					commentId: null,
					threadId: null,
					inSummary: false,
					waiver: null,
					suppressedBy: null,
				};
			}, ctx);

			const waive = async (delivery: string, author: string) => {
				await route(
					h,
					delivery,
					{
						type: "comment",
						installationId: 7,
						pr: PR,
						commentId: 42,
						author,
						authorIsBot: false,
						command: { kind: "waive", fp: FP, reason: "test fixture key" },
					},
					settings,
					ctx,
				);
				const deadline = Date.now() + 5_000;
				while ((await h.snapshot(PrStateDoc, PR, ctx))!.activeReplies.length > 0) {
					assert.ok(Date.now() < deadline, `timed out waiting for reply task (${delivery})`);
					await new Promise((r) => setTimeout(r, 25));
				}
			};

			await waive("w1", "dev");
			assert.equal((await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!.waiver, null);
			assert.ok(reactions.includes("-1"));
			assert.match(said.at(-1) ?? "", /PR author/);

			await waive("w2", "rando");
			assert.equal((await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!.waiver, null);

			await waive("w3", "lead");
			const e = (await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!;
			assert.equal(e.waiver?.by, "lead");
			assert.equal(e.status, "waived");

			const st = await h.snapshot(PrStateDoc, PR, ctx);
			const sl = await h.snapshot(SlotsDoc, ctx);
			assert.ok((st!.pending?.priority ?? false) || sl!.waiting.some((w) => w.pr === PR && w.priority));
			if (st!.pending) assert.equal(st!.pending.gateOnly, true, "waiver requeue must mark pending gateOnly");

			const scans = [
				{
					scanner: "betterleaks",
					completion: "ok" as const,
					security: true,
					durationMs: 1,
					findings: [
						{
							origin: { kind: "scanner" as const, tool: "betterleaks" },
							rule: "github-pat",
							path: "a.ts",
							startLine: 1,
							endLine: 1,
							severity: "critical" as const,
							title: "Secret",
							body: "",
							anchorText: "x",
							blocking: true,
						},
					],
				},
			];
			const fp2 = fingerprint(scans[0]!.findings[0]!);
			const g = computeGate(scans, { [fp2]: { ...e, fp: fp2 } });
			assert.equal(g.conclusion, "success");
			assert.equal(g.waived.length, 1);
		},
	);
});
