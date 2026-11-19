/**
 * M0 step 3: GitHub review mechanics against abhishekvash/bumblebee-sandbox#1 using the gh user token.
 *   GH_TOKEN=$(gh auth token) node spikes/github/run.ts
 */
import { execFileSync } from "node:child_process";
import { Octokit as Core } from "@octokit/core";
import { paginateGraphQL } from "@octokit/plugin-paginate-graphql";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { restEndpointMethods } from "@octokit/plugin-rest-endpoint-methods";
import { AnchorMap, toReviewComment } from "../../src/github/diff.ts";

const Octokit = Core.plugin(restEndpointMethods, paginateRest, paginateGraphQL);
const gh = new Octokit({
	auth: process.env.GH_TOKEN ?? execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim(),
});
const owner = "abhishekvash";
const repo = "bumblebee-sandbox";
const pull_number = 1;
const RUN = `spike-${Date.now()}`;

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
	results.push({ name, ok, detail });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

const pr = (await gh.rest.pulls.get({ owner, repo, pull_number })).data;
const head = pr.head.sha;
const diffText = (
	await gh.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
		owner,
		repo,
		pull_number,
		headers: { accept: "application/vnd.github.v3.diff" },
	})
).data as unknown as string;
const map = AnchorMap.fromDiff(diffText);
console.log(
	"files:",
	map.files.map((f) => `${f.status} ${f.oldPath} -> ${f.newPath} hunks=${f.hunks.length}`),
);

// ── anchors ──────────────────────────────────────────────────────────────
const aRight = map.anchor("src/app.ts", 2, 2); // a - b
const aLeftDeleted = map.anchor("src/app.ts", 7, 7, "LEFT"); // legacyHelper body (deleted)
const aRange = map.anchor("src/long.ts", 50, 52); // multi-line RIGHT
const aOutside = map.anchor("src/long.ts", 5, 5); // not in diff
const aCrossHunk = map.anchor("src/app.ts", 1, 12); // spans hunks → degrade
const aRename = map.anchor("README2.md", 2, 2);
check("RIGHT anchor", aRight?.kind === "line" && aRight.side === "RIGHT", JSON.stringify(aRight));
check("LEFT anchor on deleted line", aLeftDeleted?.side === "LEFT", JSON.stringify(aLeftDeleted));
check("multi-line range anchor", aRange?.kind === "range", JSON.stringify(aRange));
check("outside diff → undefined (summary)", aOutside === undefined);
check("cross-hunk range degrades", aCrossHunk !== undefined, JSON.stringify(aCrossHunk));
check("renamed file anchor uses new path", aRename?.path === "README2.md", JSON.stringify(aRename));

// ── createReview with valid anchors ──────────────────────────────────────
const marker = (fp: string) => `\n\n<!-- bb:run=${RUN} --><!-- bb:fp=${fp} -->`;
const comments = [
	toReviewComment(aRight!, `Subtraction instead of addition.${marker("fp-add")}`),
	toReviewComment(aLeftDeleted!, `Removed helper still referenced?${marker("fp-legacy")}`),
	toReviewComment(aRange!, `Range comment over 50-52.${marker("fp-range")}`),
];
const review = await gh.rest.pulls.createReview({
	owner,
	repo,
	pull_number,
	commit_id: head,
	event: "COMMENT",
	body: `Bumblebee spike review${marker("review")}`,
	comments,
});
check("createReview with RIGHT + LEFT + range", review.status === 200, `review ${review.data.id}`);

// ── 422 on bad anchor + bisect ───────────────────────────────────────────
const bad = { path: "src/long.ts", side: "RIGHT" as const, line: 5, body: `bad anchor${marker("fp-bad")}` };
const good = toReviewComment(map.anchor("src/app.ts", 11, 11)!, `divide by zero${marker("fp-div")}`);
let got422 = false;
let posted: number | undefined;
const movedToSummary: string[] = [];
async function postChunk(list: { body: string }[]): Promise<void> {
	try {
		const r = await gh.rest.pulls.createReview({
			owner,
			repo,
			pull_number,
			commit_id: head,
			event: "COMMENT",
			body: `chunk${marker(`chunk-${list.length}`)}`,
			comments: list as never,
		});
		posted = (posted ?? 0) + list.length;
		void r;
	} catch (e) {
		if ((e as { status?: number }).status !== 422) throw e;
		got422 = true;
		if (list.length === 1) {
			movedToSummary.push(list[0]!.body);
			return;
		}
		const mid = Math.floor(list.length / 2);
		await postChunk(list.slice(0, mid));
		await postChunk(list.slice(mid));
	}
}
await postChunk([good, bad]);
check("422 on unresolvable anchor rejects whole review", got422);
check(
	"bisect posts good, moves bad to summary",
	posted === 1 && movedToSummary.length === 1,
	`posted=${posted} moved=${movedToSummary.length}`,
);

// ── reconcile-by-marker ──────────────────────────────────────────────────
const allComments = await gh.paginate(gh.rest.pulls.listReviewComments, { owner, repo, pull_number, per_page: 100 });
const ours = allComments.filter((c) => c.body.includes(`bb:run=${RUN}`));
const fps = ours.map((c) => /bb:fp=([\w-]+)/.exec(c.body)?.[1]);
check("reconcile finds our comments by marker", ours.length === 4, JSON.stringify(fps));
const reviews = await gh.paginate(gh.rest.pulls.listReviews, { owner, repo, pull_number, per_page: 100 });
check(
	"reconcile finds our reviews by marker",
	reviews.filter((r) => (r.body ?? "").includes(`bb:run=${RUN}`)).length >= 2,
);

// ── reviewThreads + resolveReviewThread ──────────────────────────────────
type ThreadNode = {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	comments: { nodes: { databaseId: number; body: string }[] };
};
const threads = await gh.graphql.paginate<{ repository: { pullRequest: { reviewThreads: { nodes: ThreadNode[] } } } }>(
	`query($owner:String!,$repo:String!,$pr:Int!,$cursor:String){
	  repository(owner:$owner,name:$repo){ pullRequest(number:$pr){
	    reviewThreads(first:50, after:$cursor){ nodes{ id isResolved isOutdated comments(first:1){ nodes{ databaseId body } } }
	    pageInfo{ hasNextPage endCursor } } } } }`,
	{ owner, repo, pr: pull_number },
);
const mine = threads.repository.pullRequest.reviewThreads.nodes.filter((t) =>
	t.comments.nodes[0]?.body.includes(`bb:run=${RUN}`),
);
check("reviewThreads maps comment → thread node id", mine.length === 4 && mine.every((t) => t.id.length > 0));
const target = mine.find((t) => t.comments.nodes[0]!.body.includes("fp-add"))!;
await gh.rest.pulls.createReplyForReviewComment({
	owner,
	repo,
	pull_number,
	comment_id: target.comments.nodes[0]!.databaseId,
	body: `✅ Fixed in abc123${marker("fp-add-reply")}`,
});
const resolved = await gh.graphql<{ resolveReviewThread: { thread: { isResolved: boolean } } }>(
	`mutation($id:ID!){ resolveReviewThread(input:{threadId:$id}){ thread{ isResolved } } }`,
	{ id: target.id },
);
check("reply + resolveReviewThread (user token)", resolved.resolveReviewThread.thread.isResolved);

// ── sticky summary (issue comment) create → edit in place ────────────────
const summaryMarker = "<!-- bb:summary -->";
const listIssueComments = () =>
	gh.paginate(gh.rest.issues.listComments, { owner, repo, issue_number: pull_number, per_page: 100 });
let sticky = (await listIssueComments()).find((c) => c.body?.includes(summaryMarker));
const body = (n: number) =>
	`${summaryMarker}\n## Bumblebee\nrun ${RUN} edit ${n}\n\nMoved to summary:\n${movedToSummary.map((b) => `- ${b.split("\n")[0]}`).join("\n")}`;
if (sticky) await gh.rest.issues.updateComment({ owner, repo, comment_id: sticky.id, body: body(1) });
else sticky = (await gh.rest.issues.createComment({ owner, repo, issue_number: pull_number, body: body(1) })).data;
await gh.rest.issues.updateComment({ owner, repo, comment_id: sticky!.id, body: body(2) });
const after = (await listIssueComments()).filter((c) => c.body?.includes(summaryMarker));
check("sticky summary is one comment, edited in place", after.length === 1 && after[0]!.body!.includes("edit 2"));

// ── check run (needs App token; user tokens can't create check runs) ─────
try {
	await gh.rest.checks.create({
		owner,
		repo,
		name: "Bumblebee",
		head_sha: head,
		external_id: `${pull_number}:1`,
		status: "completed",
		conclusion: "neutral",
	});
	check("check run create", true);
} catch (e) {
	const s = (e as { status?: number }).status;
	check("check run create requires GitHub App (expected 403 with user token)", s === 403, `status ${s}`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
