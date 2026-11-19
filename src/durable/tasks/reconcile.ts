/**
 * bb.reconcile: a self-rescheduling durable task (sleepUntil every BB_RECONCILE_MS). Each pass:
 *   - repairs slots/aborts (`repair`),
 *   - lists open PRs of every known repo and feeds synthetic events for head SHAs we have not seen (missed webhooks),
 *   - closes PRs GitHub reports closed,
 *   - prunes old worktrees.
 * Synthetic deliveries are keyed `reconcile:<pr>:<sha>`, so the inbox de-duplicates them across passes.
 */
import { defineTask, type Tx } from "@earendil-works/pi-durable";
import type { PrSnapshot } from "../../github/events.ts";
import { isBotUser } from "../../github/events.ts";
import { services } from "../../runtime.ts";
import { CatalogDoc, INBOX_TTL_MS, PrStateDoc, prKey } from "../docs.ts";

type Checkpoint = { phase: "sleep" } | { phase: "pass" };

export const ReconcileTask = defineTask<{ everyMs: number }, Checkpoint, null>({
	name: "bb.reconcile",
	version: 1,
	initial: () => ({ phase: "pass" }),
	phases: {
		sleep: (task, runtime, context) => runtime.sleepUntil(Date.now() + task.input.everyMs, { phase: "pass" }, context),
		pass: async (_task, runtime, context) => {
			const s = services();
			const hooks = reconcileHooks;
			if (hooks) {
				try {
					await hooks.pass();
				} catch (e) {
					s.log.warn({ err: (e as Error).message }, "reconcile pass failed");
				}
			}
			await runtime.commit((_tx: Tx) => ({ status: "running", checkpoint: { phase: "sleep" } }), context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** The pass body lives in the server (it needs the Harness + App); the task only schedules it durably. */
export let reconcileHooks: { pass(): Promise<void> } | undefined;
export function setReconcileHooks(h: { pass(): Promise<void> }): void {
	reconcileHooks = h;
}

export type { PrSnapshot };
export { CatalogDoc, INBOX_TTL_MS, isBotUser, PrStateDoc, prKey };
