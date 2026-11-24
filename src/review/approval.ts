/**
 * Pure auto-approval decision. A 5/5 Merge Confidence score is necessary but not sufficient: approval is an
 * authorisation, so it also requires a passing gate, full AI coverage, no unmet human-review triggers, and a PR
 * whose origin and author can be trusted (same-repo branch, author with write access, not a bot, not a draft).
 *
 * Every input here comes from GitHub state or base-branch config; untrusted PR text never reaches it except through
 * the confidence score, which is why the feature is opt-in (`confidence.autoApprove`).
 */
import type { ReviewInfo } from "../github/client.ts";
import type { ConfidenceResult, HumanReviewTrigger } from "./confidence.ts";
import type { GateResult } from "./gate.ts";

export type ApprovalDecision = { readonly approve: true } | { readonly approve: false; readonly reasons: string[] };

const lower = (s: string) => s.toLowerCase();

/**
 * Logins whose current review on the PR is an approval of `headSha`. A user's latest APPROVED / CHANGES_REQUESTED /
 * DISMISSED review is their current one (a later COMMENTED review does not replace it, matching GitHub).
 */
function currentReviews(reviews: readonly ReviewInfo[]): Map<string, ReviewInfo> {
	const latest = new Map<string, ReviewInfo>();
	for (const r of reviews) {
		if (!r.user || (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED" && r.state !== "DISMISSED")) continue;
		latest.set(lower(r.user), r); // GitHub lists reviews oldest first
	}
	return latest;
}

export function approversAtHead(reviews: readonly ReviewInfo[], headSha: string): Set<string> {
	const out = new Set<string>();
	for (const [login, r] of currentReviews(reviews))
		if (r.state === "APPROVED" && r.commitId === headSha) out.add(login);
	return out;
}

/** Logins (lowercased) whose current review requests changes. */
export function changesRequestedBy(reviews: readonly ReviewInfo[]): string[] {
	return [...currentReviews(reviews)].filter(([, r]) => r.state === "CHANGES_REQUESTED").map(([login]) => login);
}

/**
 * A CODEOWNERS trigger is met when at least one of its owners (an individual `@login`, not the author) has approved
 * the head commit. Team and email owners can't be resolved without org permissions, so they never satisfy it.
 */
export function codeownersSatisfied(
	owners: readonly string[],
	approvers: ReadonlySet<string>,
	author: string,
): boolean {
	return owners.some((o) => {
		if (!o.startsWith("@") || o.includes("/")) return false;
		const login = lower(o.slice(1));
		return login !== lower(author) && approvers.has(login);
	});
}

export function decideApproval(input: {
	enabled: boolean;
	gate: GateResult;
	confidence: ConfidenceResult;
	humanTriggers: readonly HumanReviewTrigger[];
	/** Files anywhere in the PR no AI reviewer read (generated, lock, build, or repo `exclude`): coverage ignores them. */
	unreviewedPaths: readonly string[];
	/** Focused checks that didn't complete this run (they don't degrade coverage). */
	failedChecks: readonly string[];
	/** Base-branch config or check-file load errors: a dropped field or check could be a missing safeguard. */
	configErrors: readonly string[];
	/** Fresh PR state read right before deciding. */
	pull: {
		state: "open" | "closed";
		draft: boolean;
		fork?: boolean;
		headSha: string;
		author: string;
		authorType?: string;
	};
	/** Head commit this review ran on. */
	headSha: string;
	authorIsBot: boolean;
	authorCanWrite: boolean;
	botLogin: string;
	reviews: readonly ReviewInfo[];
	/** Lowercased logins (among the reviewers) with write access to the repo. */
	reviewerWriters: ReadonlySet<string>;
}): ApprovalDecision {
	if (!input.enabled) return { approve: false, reasons: ["auto-approval is off for this repo"] };
	const reasons: string[] = [];
	const { pull } = input;

	if (pull.state !== "open") reasons.push("PR is not open");
	if (pull.headSha !== input.headSha) reasons.push("PR head moved since this review");
	if (pull.draft) reasons.push("PR is a draft");
	if (pull.fork !== false) reasons.push(pull.fork ? "PR comes from a fork" : "PR origin unknown");
	if (
		input.authorIsBot ||
		pull.authorType === "Bot" ||
		pull.author.endsWith("[bot]") ||
		lower(pull.author) === lower(input.botLogin)
	)
		reasons.push("PR author is a bot");
	else if (!input.authorCanWrite) reasons.push("PR author lacks write access");

	if (input.gate.conclusion !== "success") reasons.push(`merge gate is ${input.gate.conclusion}`);
	if (!input.confidence.coverage.full) reasons.push("AI review coverage is incomplete");
	if (input.confidence.band !== 5) reasons.push(`merge confidence is ${input.confidence.band}/5`);
	// a file marked generated or vendored would otherwise ride through unreviewed
	if (input.unreviewedPaths.length > 0)
		reasons.push(`${input.unreviewedPaths.length} changed file(s) not AI-reviewed (generated, lock, or excluded)`);
	if (input.failedChecks.length > 0) reasons.push(`${input.failedChecks.length} focused check(s) didn't complete`);
	if (input.configErrors.length > 0) reasons.push("base-branch Bumblebee config has errors");
	const objectors = changesRequestedBy(input.reviews).filter((l) => l !== lower(input.botLogin));
	if (objectors.length > 0) reasons.push(`${objectors.length} reviewer(s) requested changes`);

	// code owners count only with write access (GitHub ignores the rest for CODEOWNERS too)
	const approvers = new Set(
		[...approversAtHead(input.reviews, input.headSha)].filter((l) => input.reviewerWriters.has(l)),
	);
	for (const t of input.humanTriggers) {
		if (t.kind === "codeowners" && codeownersSatisfied(t.owners ?? [], approvers, pull.author)) continue;
		reasons.push(
			t.kind === "codeowners" ? `${t.label} have not approved this commit` : `needs human review: ${t.label}`,
		);
	}

	return reasons.length === 0 ? { approve: true } : { approve: false, reasons };
}
