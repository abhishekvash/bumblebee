import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage, type TaskId } from "@earendil-works/pi-durable";
import {
	AtlasRegistryDoc,
	AtlasRepoDoc,
	INBOX_TTL_MS,
	InboxDoc,
	type PrState,
	PrStateDoc,
	SlotsDoc,
} from "../src/durable/docs.ts";
import { openHarness } from "../src/durable/harness.ts";
import { reduce, repair, route, routeAtlas } from "../src/durable/router.ts";
import type { PrSnapshot } from "../src/github/events.ts";

function initialState(): PrState {
	return {
		installationId: 7,
		conversationId: null,
		epoch: 1,
		generation: 0,
		headSha: "",
		baseSha: "",
		baseRef: "",
		author: "",
		authorIsBot: false,
		draft: false,
		closed: false,
		merged: false,
		title: "",
		body: "",
		pending: null,
		asks: [],
		active: null,
		activeReplies: [],
		lastReviewedSha: null,
		unreadPaths: [],
		forceLabel: null,
		updatedAt: 0,
	};
}

function snap(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
	return {
		installationId: 7,
		pr: "acme/api#1",
		owner: "acme",
		repo: "api",
		number: 1,
		headSha: "h1",
		baseSha: "b1",
		baseRef: "main",
		author: "dev",
		authorIsBot: false,
		draft: false,
		title: "Fix bug",
		body: "desc",
		...overrides,
	};
}

describe("router.reduce", () => {
	it("increments generation on open/push and ignores replayed push for lastReviewedSha", () => {
		const st = initialState();
		const r1 = reduce(st, { type: "pr", action: "opened", snap: snap() }, 100);
		assert.equal(st.generation, 1);
		assert.equal(r1.enqueue?.full, true);
		assert.equal(r1.enqueue?.reason, "opened");

		st.lastReviewedSha = "h1";
		const replay = reduce(st, { type: "pr", action: "push", snap: snap({ headSha: "h1" }) }, 200);
		assert.equal(replay.enqueue, null);
		assert.equal(st.generation, 1);

		st.active = { taskId: 10 as TaskId, generation: 1 };
		const r2 = reduce(st, { type: "pr", action: "push", snap: snap({ headSha: "h2" }) }, 300);
		assert.equal(st.generation, 2);
		assert.equal(r2.abortActive, true);
		assert.equal(r2.enqueue?.full, false);
	});

	it("handles draft, ready, close, reopen, command review --force, and force_label", () => {
		const st = initialState();
		st.active = { taskId: 10 as TaskId, generation: 1 };
		st.generation = 1;
		const draft = reduce(st, { type: "pr", action: "draft", snap: snap({ draft: true }) }, 100);
		assert.equal(draft.abortActive, true);
		assert.equal(draft.effects[0]?.kind, "neutral_check");

		const closed = reduce(st, { type: "closed", snap: snap(), merged: false }, 200);
		assert.equal(st.closed, true);
		assert.equal(closed.abortActive, true);

		const reopened = reduce(st, { type: "pr", action: "reopened", snap: snap({ draft: false }) }, 300);
		assert.equal(st.closed, false);
		assert.equal(st.epoch, 2);
		assert.equal(reopened.enqueue?.reason, "reopened");

		st.active = null;
		st.pending = reopened.enqueue;
		const cmd = reduce(
			st,
			{
				type: "comment",
				installationId: 7,
				pr: "acme/api#1",
				commentId: 99,
				author: "lead",
				authorIsBot: false,
				command: { kind: "review", full: true, force: true },
			},
			400,
		);
		assert.equal(cmd.promote, true);
		assert.equal(st.pending?.priority, true);
		assert.equal(st.pending?.force, "lead");
		assert.equal(cmd.effects[0]?.kind, "react");

		const lbl = reduce(st, { type: "force_label", installationId: 7, pr: "acme/api#1", by: "lead", on: true }, 500);
		assert.equal(lbl.promote, true);
		assert.equal(st.forceLabel?.by, "lead");

		reduce(st, { type: "force_label", installationId: 7, pr: "acme/api#1", by: "lead", on: false }, 600);
		assert.equal(st.forceLabel, null);
	});

	it("edited_meta updates title/body/updatedAt out of order without reverting headSha/baseSha/baseRef", () => {
		const st = initialState();
		reduce(
			st,
			{
				type: "pr",
				action: "opened",
				snap: snap({
					headSha: "head2",
					baseSha: "base2",
					baseRef: "main",
					title: "Old title",
					body: "Old body",
				}),
			},
			100,
		);
		assert.equal(st.headSha, "head2");

		// Out-of-order edited_meta webhook (e.g. from Bumblebee's own PR body PATCH) carries an older headSha/baseSha/baseRef
		const metaRes = reduce(
			st,
			{
				type: "pr",
				action: "edited_meta",
				snap: snap({
					headSha: "head1_stale",
					baseSha: "base1_stale",
					baseRef: "release-stale",
					title: "Updated title",
					body: "Updated body",
				}),
			},
			200,
		);
		assert.equal(metaRes.enqueue, null, "edited_meta must not enqueue a new review");
		assert.equal(metaRes.abortActive, false);
		assert.deepEqual(metaRes.effects, []);
		assert.equal(st.headSha, "head2", "headSha must not revert to stale snapshot");
		assert.equal(st.baseSha, "base2", "baseSha must not revert to stale snapshot");
		assert.equal(st.baseRef, "main", "baseRef must not revert to stale snapshot");
		assert.equal(st.title, "Updated title");
		assert.equal(st.body, "Updated body");
		assert.equal(st.updatedAt, 200);
	});
});

describe("router.repair", () => {
	it("frees slots held by dead tasks, re-queues pending work, and prunes expired inbox entries", async () => {
		const h = await openHarness(new MemoryStorage(), createModels());
		after(() => h.close(ctx));
		const settings = { maxReviews: 2, paused: true };
		// seed dead slot holder + expired inbox entry
		await h.commit(async (tx) => {
			const st = await tx.doc(PrStateDoc, "acme/api#5", { installationId: 7 });
			st.headSha = "h1";
			st.baseSha = "b1";
			st.baseRef = "main";
			st.generation = 2;
			st.active = { taskId: 9999 as TaskId, generation: 1 };
			st.pending = { generation: 2, reason: "push", priority: false, full: false, aiEnabled: true };
			const slots = await tx.doc(SlotsDoc);
			slots.held["9999"] = "acme/api#5";
			const inbox = await tx.doc(InboxDoc);
			inbox.seen.old = 1;
			inbox.seen.fresh = 10_000_000_000;
		}, ctx);

		const rep = await repair(h, settings, ctx, INBOX_TTL_MS, 10_000_000_000);
		assert.deepEqual(rep.freed, ["9999:acme/api#5"]);
		const slots = await h.snapshot(SlotsDoc, ctx);
		assert.equal(slots?.held["9999"], undefined);
		assert.ok(slots?.waiting.some((w) => w.pr === "acme/api#5"));
		const st = await h.snapshot(PrStateDoc, "acme/api#5", ctx);
		assert.equal(st?.active, null);
		const inbox = await h.snapshot(InboxDoc, ctx);
		assert.equal(inbox?.seen.old, undefined);
		assert.equal(inbox?.seen.fresh, 10_000_000_000);

		// verify route dedupes deliveries cleanly
		const first = await route(h, "del-1", { type: "ignore", reason: "noop" }, settings, ctx);
		const dup = await route(h, "del-1", { type: "ignore", reason: "noop" }, settings, ctx);
		assert.equal(first.duplicate, false);
		assert.equal(dup.duplicate, true);
	});

	it("routes merged PRs and push_default into AtlasRepoDoc only when atlasEnabled, enforces cooldown, and clears dead Atlas tasks", async () => {
		const h = await openHarness(new MemoryStorage(), createModels());
		after(() => h.close(ctx));

		// Inert when atlasEnabled is false
		const disabledRes = await routeAtlas(
			h,
			"atlas-off-1",
			{
				kind: "push_default",
				installationId: 7,
				repo: "acme/api",
				defaultBranch: "main",
				cloneUrl: "https://github.com/acme/api.git",
			},
			{ maxReviews: 2, paused: true, atlasEnabled: false },
			ctx,
			1000,
		);
		assert.equal(disabledRes.queued, false);
		assert.equal(await h.snapshot(AtlasRepoDoc, "acme/api", ctx), undefined);

		const atlasSettings = { maxReviews: 2, paused: true, atlasEnabled: true };
		// Merged PR onto default branch records pendingPr + marks repo dirty
		await route(
			h,
			"closed-merge-1",
			{
				type: "closed",
				snap: snap({ number: 44, baseRef: "main", title: "Merge feature" }),
				merged: true,
				mergeSha: "m44",
				defaultBranch: "main",
				cloneUrl: "https://github.com/acme/api.git",
			},
			atlasSettings,
			ctx,
			2000,
		);
		const afterMerge = await h.snapshot(AtlasRepoDoc, "acme/api", ctx);
		assert.equal(afterMerge?.dirty, true);
		assert.equal(afterMerge?.pendingPrs[0]?.pr, 44);
		assert.equal(afterMerge?.pendingPrs[0]?.mergeSha, "m44");

		// Manual refresh cooldown check
		const man1 = await routeAtlas(
			h,
			undefined,
			{ kind: "refresh", repo: "acme/api", manual: true },
			atlasSettings,
			ctx,
			10_000,
		);
		assert.equal(man1.queued, true);
		const man2 = await routeAtlas(
			h,
			undefined,
			{ kind: "refresh", repo: "acme/api", manual: true },
			atlasSettings,
			ctx,
			11_000,
		);
		assert.equal(man2.queued, false);
		assert.ok(man2.cooldownUntil && man2.cooldownUntil > 11_000);

		// Repair frees dead activeTaskId on AtlasRepoDoc
		await h.commit(async (tx) => {
			const reg = await tx.doc(AtlasRegistryDoc);
			reg.repos["acme/api"] = { updatedAt: 12_000 };
			const st = await tx.doc(AtlasRepoDoc, "acme/api", {});
			st.activeTaskId = 8888 as TaskId;
		}, ctx);
		const rep = await repair(h, atlasSettings, ctx, INBOX_TTL_MS, 20_000);
		assert.ok(rep.freed.includes("8888:acme/api#0"));
		assert.equal((await h.snapshot(AtlasRepoDoc, "acme/api", ctx))?.activeTaskId, null);

		// Low: merged PR without defaultBranch on un-enrolled repo does not guess defaultBranch from PR baseRef
		await route(
			h,
			"closed-unknown-default",
			{
				type: "closed",
				snap: snap({ owner: "acme", repo: "unknown", pr: "acme/unknown#1", number: 1, baseRef: "release-2" }),
				merged: true,
			},
			atlasSettings,
			ctx,
			21_000,
		);
		assert.equal(await h.snapshot(AtlasRepoDoc, "acme/unknown", ctx), undefined);

		// M4: repair() snapshots activeTaskId BEFORE inspect(), so live tasks remain protected without clearing activeTaskId
		await routeAtlas(
			h,
			"atlas-live-race",
			{ kind: "push_default", installationId: 7, repo: "acme/race", defaultBranch: "main", cloneUrl: "x" },
			{ maxReviews: 2, paused: false, atlasEnabled: true },
			ctx,
			22_000,
		);
		const liveDoc = await h.snapshot(AtlasRepoDoc, "acme/race", ctx);
		assert.ok(liveDoc?.activeTaskId !== null);
		const raceRepair = await repair(h, { maxReviews: 2, paused: false, atlasEnabled: true }, ctx, INBOX_TTL_MS, 23_000);
		assert.equal(
			raceRepair.freed.some((f) => f.includes("acme/race")),
			false,
		);
	});
});
