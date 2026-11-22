/**
 * Durable Harness factory: installs all Bumblebee task kinds and tool extensions.
 * Kept separate from `server.ts` so tests can open a Harness without pulling in HTTP/admin/tooluser boot code.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, type Storage } from "@earendil-works/pi-durable";
import { REVIEWER_CODEMODE } from "../agents/codemode.ts";
import { ReviewerTools } from "../agents/tools.ts";
import { AtlasEditorTools } from "../atlas/editor.ts";
import { errorMessage, isRecord } from "../core/errors.ts";
import { log } from "../log.ts";
import type { createBumblebeeModels } from "../models/index.ts";
import { ConsolidateTools } from "../review/consolidate.ts";
import { DescribeTools } from "../review/describe.ts";
import { DesignTools } from "../review/design/task.ts";
import { HuntTools } from "../review/hunt.ts";
import { RecheckTools } from "../review/recheck.ts";
import { VerifyTools } from "../review/verify.ts";
import { AtlasMergeTask } from "./tasks/atlas-merge.ts";
import { ReconcileTask } from "./tasks/reconcile.ts";
import { ReplyTools } from "./tasks/reply-tools.ts";
import { ReplyTask } from "./tasks/reply.ts";
import { ReviewTask } from "./tasks/review.ts";

export const ALL_TASKS = [ReviewTask, ReplyTask, ReconcileTask, AtlasMergeTask];

export async function openHarness(
	storage: Storage,
	models: Awaited<ReturnType<typeof createBumblebeeModels>>,
): Promise<Harness> {
	const registry = createRegistry();
	registry.install(defineExtension({ name: "bb.tasks", tasks: ALL_TASKS }));
	// tool extensions are selected per conversation by name and resolved against this registry
	registry.install(ReviewerTools);
	registry.install(REVIEWER_CODEMODE);
	registry.install(ReplyTools);
	registry.install(DesignTools);
	registry.install(VerifyTools);
	registry.install(HuntTools);
	registry.install(ConsolidateTools);
	registry.install(RecheckTools);
	registry.install(DescribeTools);
	registry.install(AtlasEditorTools);
	return Harness.open(
		storage,
		{
			models,
			registry,
			onReport: (r) => {
				const err = isRecord(r) && "error" in r && r.error !== undefined ? errorMessage(r.error) : "";
				log.warn({ kind: r.kind, err: err.slice(0, 300) }, "durable report");
			},
		},
		ctx,
	);
}
