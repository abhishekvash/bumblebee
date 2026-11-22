import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { Outbox } from "../src/durable/docs.ts";
import type { GitHubPort, PullInfo } from "../src/github/client.ts";
import { Publisher } from "../src/github/outbox.ts";
import {
	DESCRIPTION_END,
	DESCRIPTION_START,
	descriptionHasRun,
	descriptionSemanticallyEqual,
	extractDescriptionBlock,
	runMarker,
	sanitizeNarratorText,
	spliceDescriptionBlock,
	stripDescriptionBlock,
} from "../src/review/markers.ts";
import { parseDiagramSpec, renderMermaid } from "../src/review/mermaid.ts";

describe("PR description markers & sanitization", () => {
	const block = [
		DESCRIPTION_START,
		"### 🐝 Bumblebee Overview",
		"",
		"Summary text.",
		"",
		"<sub>head `1234567` · updated by Bumblebee</sub>",
		runMarker("1.1"),
		DESCRIPTION_END,
	].join("\n");

	it("splices into empty body, appends cleanly, replaces idempotently, and leaves author text byte-for-byte intact", () => {
		assert.equal(spliceDescriptionBlock("", block), block);

		const author = "Author intro\r\nToken placeholder ghp_0123456789abcdef0123456789abcdef0123\r\n";
		const appended = spliceDescriptionBlock(author, block);
		assert.ok(
			appended.startsWith("Author intro\r\nToken placeholder ghp_0123456789abcdef0123456789abcdef0123\r\n\r\n"),
		);
		assert.ok(appended.endsWith(DESCRIPTION_END));

		// Updating replaces in place while preserving CRLF author text byte-for-byte
		const block2 = block.replace("Summary text.", "Updated summary.");
		const replaced = spliceDescriptionBlock(appended, block2);
		assert.ok(
			replaced.startsWith("Author intro\r\nToken placeholder ghp_0123456789abcdef0123456789abcdef0123\r\n\r\n"),
		);
		assert.ok(replaced.includes("Updated summary."));
		assert.ok(!replaced.includes("Summary text."));

		// Stripping restores exact author content
		assert.equal(
			stripDescriptionBlock(replaced),
			"Author intro\r\nToken placeholder ghp_0123456789abcdef0123456789abcdef0123",
		);
		// Opt-out (empty block) strips cleanly
		assert.equal(
			spliceDescriptionBlock(replaced, ""),
			"Author intro\r\nToken placeholder ghp_0123456789abcdef0123456789abcdef0123",
		);
	});

	it("never deletes text after an orphan START marker or duplicate markers", () => {
		const orphanStart = `Before\n${DESCRIPTION_START}\nImportant author notes that must survive`;
		assert.equal(extractDescriptionBlock(orphanStart), null);
		assert.equal(stripDescriptionBlock(orphanStart), "Before\nImportant author notes that must survive");

		const spliced = spliceDescriptionBlock(orphanStart, block);
		assert.ok(spliced.includes("Important author notes that must survive"));
		assert.ok(spliced.endsWith(DESCRIPTION_END));

		const dup = `${block}\n\nAuthor middle\n\n${block}`;
		assert.equal(extractDescriptionBlock(dup), null);
		const strippedDup = stripDescriptionBlock(dup);
		assert.equal(strippedDup, "Author middle");

		// Duplicate complete blocks after author text strip BOTH old blocks cleanly without turning old text into author text
		const block2 = block.replace("Summary text.", "Older summary 2.");
		const block3 = block.replace("Summary text.", "Fresh summary 3.");
		const dupTail = `Author intro\n\n${block}\n\n${block2}`;
		assert.equal(stripDescriptionBlock(dupTail), "Author intro");
		const resplicedDup = spliceDescriptionBlock(dupTail, block3);
		assert.ok(resplicedDup.startsWith("Author intro\n\n"));
		assert.ok(!resplicedDup.includes("Older summary 2."));
		assert.ok(!resplicedDup.includes("Summary text."));
		assert.ok(resplicedDup.includes("Fresh summary 3."));
		assert.ok(extractDescriptionBlock(resplicedDup) !== null);
	});

	it("checks run markers inside the block only and ignores volatile head/run lines in semantic compare", () => {
		const spoofedOutside = `Author spoof ${runMarker("1.99")}\n\n${block}`;
		assert.equal(descriptionHasRun(spoofedOutside, "1.99"), false);
		assert.equal(descriptionHasRun(spoofedOutside, "1.1"), true);

		const sameMeaningDifferentRun = block
			.replace("1234567", "abcdef0")
			.replace(runMarker("1.1"), runMarker("2.5"))
			.replace(/\n/g, "\r\n");
		assert.equal(descriptionSemanticallyEqual(spoofedOutside, sameMeaningDifferentRun), true);

		const changedScore = block.replace("Summary text.", "Confidence dropped.");
		assert.equal(descriptionSemanticallyEqual(spoofedOutside, changedScore), false);
	});

	it("neutralizes @mentions, strips images/HTML/links/autolinks/refs, defangs bare URLs, and backticks issue refs", () => {
		const raw = [
			"Ping @alice and @org/payments (keep `@safe/team`), see ![img](https://evil.test/x.png) [click](https://evil.test)",
			"<https://evil.test/login> [phish][1] https://evil.example/path See #123 and acme/api#42 `<script>` <script>alert(1)</script>",
			"",
			"[1]: https://evil.test/ref",
		].join("\n");
		const out = sanitizeNarratorText(raw);
		assert.ok(out.includes("@\u200balice"));
		assert.ok(out.includes("@\u200borg/payments"));
		assert.ok(out.includes("`@safe/team`"));
		assert.ok(!/https?:\/\//i.test(out), "no live HTTP(S) URLs should survive");
		assert.ok(out.includes("https:/\u200b/evil.example/path"));
		assert.ok(!out.includes("[1]:"));
		assert.ok(out.includes("phish"));
		assert.ok(out.includes("`#123`"));
		assert.ok(out.includes("`acme/api#42`"));
		assert.ok(!out.includes("<script>alert"));
		assert.ok(out.includes("click"));
		assert.equal(sanitizeNarratorText(out), out, "sanitization must remain idempotent");
	});
});

describe("Publisher.upsertDescription", () => {
	const makePublisher = (state: { headSha: string; body: string }, patchCalls: string[], runId = "1.1") => {
		const outboxByKey: Record<string, Outbox> = {};
		const pull: PullInfo = {
			number: 1,
			state: "open",
			merged: false,
			draft: false,
			headSha: state.headSha,
			headRef: "feat",
			baseSha: "base0",
			baseRef: "main",
			author: "alice",
			authorType: "User",
			title: "Demo",
			body: state.body,
			cloneUrl: "/tmp/nope",
			defaultBranch: "main",
		};
		const gh: GitHubPort = {
			token: async () => "",
			pull: async () => ({ ...pull, headSha: state.headSha, body: state.body }),
			listOpenPulls: async () => [],
			permission: async () => "write",
			createReview: async () => ({ id: 1 }),
			listReviewComments: async () => [],
			listReviews: async () => [],
			replyToComment: async () => ({ id: 1 }),
			listIssueComments: async () => [],
			createIssueComment: async () => ({ id: 1 }),
			updateIssueComment: async () => undefined,
			updatePullBody: async (_o, _r, _n, body) => {
				patchCalls.push(body);
				state.body = body;
			},
			addReaction: async () => undefined,
			reviewThreads: async () => [],
			resolveThread: async () => true,
			createCheckRun: async () => ({ id: 1 }),
			updateCheckRun: async () => undefined,
			findCheckRun: async () => undefined,
		};
		const commit = async <T>(change: (tx: Tx) => T | Promise<T>) => {
			const fakeTx = {
				doc: async (_doc: unknown, key: string) => {
					outboxByKey[key] ??= { intents: {} };
					return outboxByKey[key];
				},
			} as unknown as Tx;
			return await change(fakeTx);
		};
		const pub = new Publisher({
			gh,
			owner: "acme",
			repo: "api",
			number: 1,
			runKey: "acme/api#1:1",
			runId,
			commit,
			snapshot: async (key) => outboxByKey[key],
			context: ctx,
			botLogin: "bumblebee[bot]",
		});
		return { pub, outboxByKey };
	};

	it("aborts update cleanly when live headSha moved before PATCH", async () => {
		const patches: string[] = [];
		const { pub } = makePublisher({ headSha: "head2_newer", body: "Author text" }, patches);
		const res = await pub.upsertDescription(
			`${DESCRIPTION_START}\n### 🐝 Bumblebee Overview\n${runMarker("1.1")}\n${DESCRIPTION_END}`,
			"final.1",
			{ expectedHeadSha: "head1" },
		);
		assert.deepEqual(res, { updated: false, reason: "head_moved" });
		assert.equal(patches.length, 0);
	});

	it("shrinks progressively under 65k ceiling and returns body_size_limit when even shrunk exceeds limit", async () => {
		const hugeAuthor = "x".repeat(64_900);
		const patches: string[] = [];
		const { pub } = makePublisher({ headSha: "h1", body: hugeAuthor }, patches);
		const fullBlock = `${DESCRIPTION_START}\n${"b".repeat(120)}\n${runMarker("1.1")}\n${DESCRIPTION_END}`;
		const compactBlock = `${DESCRIPTION_START}\nmin\n${runMarker("1.1")}\n${DESCRIPTION_END}`;

		// Shrink succeeds when compact fits within remaining 65,000 - 64,900 - 16 = 84 chars
		const okRes = await pub.upsertDescription(fullBlock, "final.1", {
			expectedHeadSha: "h1",
			shrink: (maxChars) => (compactBlock.length <= maxChars ? compactBlock : null),
		});
		assert.deepEqual(okRes, { updated: true, reason: "updated" });
		assert.equal(patches.length, 1);

		// Returns body_size_limit and avoids PATCH when even shrunk block does not fit
		const { pub: pub2 } = makePublisher({ headSha: "h1", body: "y".repeat(64_995) }, patches, "1.2");
		const failRes = await pub2.upsertDescription(fullBlock, "final.2", {
			expectedHeadSha: "h1",
			shrink: () => null,
		});
		assert.deepEqual(failRes, { updated: false, reason: "body_size_limit" });
		assert.equal(patches.length, 1);
	});

	it("reconciles pending intent after crash via descriptionHasRun without patching twice", async () => {
		const patches: string[] = [];
		const block = `${DESCRIPTION_START}\n### 🐝 Bumblebee Overview\n${runMarker("1.9")}\n${DESCRIPTION_END}`;
		const { pub, outboxByKey } = makePublisher({ headSha: "h1", body: `Intro\n\n${block}` }, patches, "1.9");
		outboxByKey["acme/api#1:1@1.9"] = {
			intents: { "description.final.1": { state: "pending", result: null, at: 1 } },
		};
		const res = await pub.upsertDescription(block, "final.1", { expectedHeadSha: "h1" });
		assert.deepEqual(res, { updated: true, reason: "reconciled" });
		assert.equal(patches.length, 0);
	});
});

describe("structured Mermaid renderer", () => {
	it("renders flowcharts safely even with reserved-word IDs (`end`) and special label characters", () => {
		const spec = parseDiagramSpec({
			kind: "flowchart",
			direction: "LR",
			groups: [
				{
					label: "Before (old)",
					nodes: [
						{ id: "start", label: "Cart [Step 1] <script> %%{init}%%" },
						{ id: "end", label: "Review #2; Confirm" },
					],
				},
			],
			nodes: [{ id: "after", label: 'Single "Modal" Step' }],
			edges: [
				{ from: "start", to: "end", label: 'next -> "pay"' },
				{ from: "end", to: "after" },
			],
		});
		assert.ok(spec);
		const mermaid = renderMermaid(spec);
		assert.ok(mermaid);
		assert.match(mermaid, /^flowchart LR/);
		assert.match(mermaid, /n0\["Cart \[Step 1\]"/);
		assert.match(mermaid, /n1\["Review #2; Confirm"\]/);
		assert.ok(!mermaid.includes("%%{"));
		assert.ok(!mermaid.includes("<script>"));
		assert.ok(!/\bend\s+-->/.test(mermaid), "reserved keyword `end` must not be emitted as a raw node id");
	});

	it("renders sequence diagrams and rejects oversized/empty graphs", () => {
		const seq = parseDiagramSpec({
			kind: "sequence",
			participants: [
				{ id: "client", label: "Web Client" },
				{ id: "api", label: "API; Gateway:" },
			],
			steps: [
				{ from: "client", to: "api", label: "POST /checkout" },
				{ from: "api", to: "client", label: "200 OK", dashed: true },
			],
		});
		assert.ok(seq);
		const out = renderMermaid(seq);
		assert.ok(out);
		assert.match(out, /^sequenceDiagram/);
		assert.match(out, /p0->>p1: POST \/checkout/);
		assert.match(out, /p1-->>p0: 200 OK/);

		const tooBig = parseDiagramSpec({
			kind: "flowchart",
			nodes: Array.from({ length: 13 }, (_, i) => ({ id: `k${i}`, label: `Node ${i}` })),
			edges: [{ from: "k0", to: "k1" }],
		});
		assert.equal(tooBig, undefined);
	});
});
