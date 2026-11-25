/**
 * What a task does when a model it needs is unavailable for longer than an in-process wait (`RetryLater`): the one
 * place that words it, decides it, and waits it out. Every durable task and the local CLI go through here, so a
 * rate limit is never silent and never handled two ways.
 *
 *   "wait": sleep durably until the model is back, then rerun the phase (background work nobody is watching);
 *   "fail": stop now and say which model is limited and until when. The caller decides what follows: a PR review
 *           queues its own re-review for that time (`RequeueTask`), the CLI tells the user to rerun with `--wait`.
 *
 * A model that stays unavailable is retried at most `maxRetries` times; then the decision is "give_up", so a review
 * can't requeue itself forever behind a quota that never resets.
 */
import type { Context } from "@earendil-works/chord/context";
import { PIPELINE_DEFAULTS } from "../config/constants.ts";
import { RetryLater } from "../models/admission.ts";
import { services } from "../runtime.ts";
import type { AnyRuntime } from "./util.ts";

export { RetryLater };

export type UnavailablePolicy = "wait" | "fail";

export type UnavailableDecision =
	| { kind: "wait"; until: number; note: string }
	| { kind: "fail"; retryAt: number; note: string }
	| { kind: "give_up"; note: string };

/** How many times a review may stop for one model and come back (requeues for PR reviews, waits for the CLI). */
export const MAX_MODEL_RETRIES = PIPELINE_DEFAULTS.modelRetries;

/**
 * The shortest wait before retry `n + 1` (after `n` earlier stops): 5 min, doubling. A limit without a reset time
 * cools for 5 minutes, so without this the retries could all be spent within half an hour of a usage limit that
 * lasts hours; with it they span about 5 hours.
 */
export function retryFloorMs(retries: number): number {
	return 5 * 60_000 * 2 ** Math.max(0, retries);
}

/** Clock time for people: `14:30 UTC` (server) or the local `14:30` (CLI), with the date when it isn't today. */
export function clockTime(at: number, opts: { timeZone?: "UTC" | "local"; now?: number } = {}): string {
	const local = opts.timeZone === "local";
	const tz = local ? undefined : "UTC";
	const d = new Date(at);
	const today = new Date(opts.now ?? Date.now());
	const day = (x: Date) => x.toLocaleDateString("en-CA", tz ? { timeZone: tz } : {});
	const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(tz ? { timeZone: tz } : {}) });
	return `${day(d) === day(today) ? "" : `${day(d)} `}${time}${local ? "" : " UTC"}`;
}

/** "claude-code/claude-opus-5-5 is rate-limited until 14:30 UTC" (or "…; retrying after ~14:30 UTC" for a guess). */
export function unavailableNote(e: RetryLater, opts: { timeZone?: "UTC" | "local"; now?: number } = {}): string {
	const who = e.model ?? "a model this review needs";
	const when = clockTime(e.retryAt, opts);
	return e.estimated ? `${who} hit its usage limit; retrying after ~${when}` : `${who} is unavailable until ${when}`;
}

/**
 * Decide what to do about `e`. `retries` is how many times this work already stopped for a model (a requeued
 * review's attempt, the CLI's wait count).
 */
export function decideUnavailable(
	e: RetryLater,
	a: { policy: UnavailablePolicy; retries: number; timeZone?: "UTC" | "local"; maxRetries?: number; now?: number },
): UnavailableDecision {
	const note = unavailableNote(e, a.timeZone ? { timeZone: a.timeZone } : {});
	if (a.retries >= (a.maxRetries ?? MAX_MODEL_RETRIES)) return { kind: "give_up", note };
	// the first stop trusts the reset time; later ones back off, so the retry budget outlasts a long limit
	const at = Math.max(e.retryAt, a.retries > 0 ? (a.now ?? Date.now()) + retryFloorMs(a.retries) : 0) + 5_000;
	if (a.policy === "wait") return { kind: "wait", until: at, note };
	return { kind: "fail", retryAt: at, note };
}

/** Wait out `e` durably: log it, sleep until the model is back (or `until`), and rerun `phase`. */
export async function waitOut(
	runtime: AnyRuntime,
	e: RetryLater,
	phase: string,
	fields: Record<string, unknown>,
	context: Context,
	until: number = e.retryAt + 5_000,
): Promise<void> {
	try {
		services().log.info(
			{ ...fields, phase, model: e.model, retryAt: new Date(e.retryAt).toISOString() },
			`model unavailable; waiting (${unavailableNote(e)})`,
		);
	} catch {
		/* no logger */
	}
	await runtime.sleepUntil(until, { phase }, context);
}
