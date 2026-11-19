/**
 * Waiver authz (real bb.reply task, fake GitHub):
 *   - PR author waiving → refused (👎 + explanation), ledger unchanged;
 *   - non-author maintainer → waived, ledger records approver + reason, a priority re-review is queued;
 *   - gate with the waiver no longer blocks on that fp.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { loadConfig } from "../../src/config/env.ts";
import { LedgerDoc, PrStateDoc, SlotsDoc } from "../../src/durable/docs.ts";
import { route } from "../../src/durable/router.ts";
import type { GitHubPort } from "../../src/github/client.ts";
import { log } from "../../src/log.ts";
import { computeGate } from "../../src/review/gate.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness } from "../../src/server.ts";

process.env.BB_DEBOUNCE_ALL = "1";
const said: string[] = [];
const reactions: string[] = [];
const perms: Record<string, string> = { dev: "write", lead: "maintain", rando: "read" };
const gh = {
	permission: async (_o: string, _r: string, u: string) => perms[u] ?? "none",
	createIssueComment: async (_o: string, _r: string, _n: number, b: string) => (said.push(b), { id: 1 }),
	replyToComment: async (_o: string, _r: string, _n: number, _c: number, b: string) => (said.push(b), { id: 1 }),
	addReaction: async (_o: string, _r: string, _c: number, r: string) => void reactions.push(r),
	token: async () => "x",
} as unknown as GitHubPort;
const settings = { maxReviews: 1, paused: false, debounceMs: 600_000 };
setServices({
	config: loadConfig({ BB_DATA_DIR: "/tmp/bb-waive" }),
	log,
	settings,
	botLogin: "bumblebee[bot]",
	github: () => gh,
} as never);
const h = await openHarness(new MemoryStorage(), createModels() as never);
h.resume();
const PR = "acme/api#9";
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
// seed a blocking secret finding in the ledger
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
const results: [string, boolean][] = [];
const check = (n: string, ok: boolean, d = "") => (
	results.push([n, ok]), console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? ` - ${d}` : ""}`)
);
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
	for (let i = 0; i < 50 && (await h.snapshot(PrStateDoc, PR, ctx))!.activeReplies.length > 0; i++)
		await new Promise((r) => setTimeout(r, 50));
};
await waive("w1", "dev"); // PR author
check(
	"author waiver refused",
	(await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!.waiver === null &&
		reactions.includes("-1") &&
		/PR author/.test(said.at(-1) ?? ""),
	said.at(-1),
);
await waive("w2", "rando"); // no write
check("read-only user refused", (await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!.waiver === null);
await waive("w3", "lead"); // maintainer, not author
const e = (await h.snapshot(LedgerDoc, PR, ctx))!.entries[FP]!;
check("maintainer waiver recorded", e.waiver?.by === "lead" && e.status === "waived", JSON.stringify(e.waiver));
const st = await h.snapshot(PrStateDoc, PR, ctx);
const sl = await h.snapshot(SlotsDoc, ctx);
check(
	"priority re-review queued",
	(st!.pending?.priority ?? false) || sl!.waiting.some((w) => w.pr === PR && w.priority),
	JSON.stringify({ pending: st!.pending, waiting: sl!.waiting }),
);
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
const { fingerprint } = await import("../../src/review/finding.ts");
const fp2 = fingerprint(scans[0]!.findings[0]!);
const g = computeGate(scans, { [fp2]: { ...e, fp: fp2 } });
check("gate honours waiver", g.conclusion === "success" && g.waived.length === 1, JSON.stringify(g));
console.log(`\n${results.filter((r) => r[1]).length}/${results.length} passed`);
await h.close(ctx);
