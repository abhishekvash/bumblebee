/**
 * Durable Harness factory: installs all Bumblebee task kinds and tool extensions.
 * Kept separate from `server.ts` so tests can open a Harness without pulling in HTTP/admin/tooluser boot code.
 */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, type Report, type Storage } from "@earendil-works/pi-durable";
import { REVIEWER_CODEMODE } from "../agents/codemode.ts";
import { ReviewerTools } from "../agents/tools.ts";
import { AtlasEditorTools } from "../atlas/editor.ts";
import { errorMessage, serializeError, toError } from "../core/errors.ts";
import { redactSecrets } from "../core/redact.ts";
import { log } from "../log.ts";
import type { createBumblebeeModels } from "../models/index.ts";
import { ConsolidateTools } from "../review/consolidate.ts";
import { DescribeTools } from "../review/describe.ts";
import { DesignTools } from "../review/design/task.ts";
import { HuntTools } from "../review/hunt.ts";
import { RecheckTools } from "../review/recheck.ts";
import { VerifyTools } from "../review/verify.ts";
import { captureDegraded, captureError } from "../sentry.ts";
import { AtlasMergeTask } from "./tasks/atlas-merge.ts";
import { ReconcileTask } from "./tasks/reconcile.ts";
import { ReplyTools } from "./tasks/reply-tools.ts";
import { ReplyTask } from "./tasks/reply.ts";
import { ReviewRequeueTask, ReviewTask } from "./tasks/review.ts";

export const ALL_TASKS = [ReviewTask, ReviewRequeueTask, ReplyTask, ReconcileTask, AtlasMergeTask];

export type OpenHarnessOptions = {
	/** Called on unrecoverable `storage_failed` reports so the server can exit instead of running as a zombie. */
	readonly onFatal?: (reason: string, error: unknown) => void;
	/** Task kinds to install (default: every Bumblebee task). The local review installs only its own. */
	readonly tasks?: Parameters<typeof defineExtension>[0]["tasks"];
};

function handleHarnessReport(r: Report, opts?: OpenHarnessOptions): void {
	const err = serializeError(r.error);
	if (r.kind === "storage_failed") {
		log.fatal({ kind: r.kind, err }, "durable storage failed");
		captureError(r.error, {
			component: "durable.harness",
			level: "fatal",
			tags: { reportKind: r.kind },
			fingerprint: ["durable.harness", "storage_failed"],
			force: true,
		});
		opts?.onFatal?.("storage_failed", r.error);
		return;
	}
	if (r.kind === "task_faulted" || r.kind === "task_interrupted") {
		log.error({ kind: r.kind, taskKind: r.task.kind, taskId: r.task.id, reason: r.reason, err }, "durable task failed");
		if (r.task.kind === "bb.reconcile") {
			captureDegraded("reconcile.task", `durable reconciler task ${r.kind} (${r.reason})`, {
				component: "durable.harness",
				level: "error",
				tags: { reportKind: r.kind, taskKind: r.task.kind, reason: r.reason },
				extra: { detail: redactSecrets(errorMessage(r.error)).slice(0, 300) },
			});
			return;
		}
		captureError(r.error, {
			component: "durable.harness",
			tags: {
				reportKind: r.kind,
				taskKind: r.task.kind,
				reason: r.reason,
			},
			extra: { taskId: r.task.id },
			fingerprint: ["durable.harness", r.kind, r.task.kind],
		});
		return;
	}
	if (r.kind === "task_outdated" || r.kind === "migration_failed") {
		log.warn(
			{ kind: r.kind, taskKind: r.task.kind, taskId: r.task.id, err },
			"durable task outdated or migration failed",
		);
		captureDegraded(`durable.${r.kind}.${r.task.kind}`, `durable ${r.kind} for ${r.task.kind}`, {
			component: "durable.harness",
			level: r.kind === "migration_failed" ? "error" : "warning",
			tags: { reportKind: r.kind, taskKind: r.task.kind },
			extra: { taskId: r.task.id, detail: redactSecrets(errorMessage(r.error)).slice(0, 200) },
		});
		return;
	}
	if (r.kind === "extension_error" || r.kind === "task_error") {
		const taskKind = r.task?.kind;
		const taskId = r.task?.id;
		log.warn({ kind: r.kind, ...(taskKind ? { taskKind, taskId } : {}), err }, "durable extension/task report");
		// Avoid forwarding raw model/PR excerpts that may appear in extension_error or task_error messages.
		const errName = toError(r.error).name;
		captureDegraded(`durable.${r.kind}.${taskKind ?? "unknown"}`, `durable ${r.kind} (${errName})`, {
			component: "durable.harness",
			level: "warning",
			tags: {
				reportKind: r.kind,
				errorName: errName,
				...(taskKind ? { taskKind } : {}),
			},
			extra: {
				...(taskId !== undefined ? { taskId } : {}),
				...(r.extension ? { extension: r.extension } : {}),
				detail: redactSecrets(errorMessage(r.error)).slice(0, 200),
			},
		});
		return;
	}
	const taskKind = "task" in r && r.task ? r.task.kind : undefined;
	const taskId = "task" in r && r.task ? r.task.id : undefined;
	log.warn({ kind: r.kind, ...(taskKind ? { taskKind, taskId } : {}), err }, "durable report");
	captureError(r.error, {
		component: "durable.harness",
		level: "warning",
		tags: {
			reportKind: r.kind,
			...(taskKind ? { taskKind } : {}),
		},
		...(taskId !== undefined ? { extra: { taskId } } : {}),
		fingerprint: ["durable.harness", r.kind, ...(taskKind ? [taskKind] : [])],
	});
}

export async function openHarness(
	storage: Storage,
	models: Awaited<ReturnType<typeof createBumblebeeModels>>,
	opts?: OpenHarnessOptions,
): Promise<Harness> {
	const registry = createRegistry();
	registry.install(defineExtension({ name: "bb.tasks", tasks: opts?.tasks ?? ALL_TASKS }));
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
			onReport: (r) => handleHarnessReport(r, opts),
		},
		ctx,
	);
}
