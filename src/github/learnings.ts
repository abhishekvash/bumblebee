/**
 * Rolling learnings PR: one branch `bumblebee/learnings` per repo, one open PR; each accepted lesson is appended
 * to `.bumblebee/learnings.md` as a commit. Humans review and merge. Reviews read the file from BASE, so only
 * merged learnings take effect.
 */
import { httpStatus } from "../core/errors.ts";
import { KeyedQueue } from "../core/keyed-queue.ts";
import { must } from "../core/must.ts";
import { redactSecrets } from "../core/redact.ts";
import { type GitHubPort, OctokitPort } from "./client.ts";

const BRANCH = "bumblebee/learnings";
const FILE = ".bumblebee/learnings.md";
const MAX_LESSON = 500;
/** The whole file goes into review prompts verbatim; past this, maintainers prune before more is appended. */
const MAX_FILE = 20_000;

/** Absent only on 404; permission or transient errors propagate. */
async function orAbsent<T>(p: Promise<T>): Promise<T | undefined> {
	try {
		return await p;
	} catch (e: unknown) {
		if (httpStatus(e) === 404) return undefined;
		throw e;
	}
}
/** 422 on PR creation: the branch has no commits over base. */
async function orNoDiff<T>(p: Promise<T>): Promise<T | undefined> {
	try {
		return await p;
	} catch (e: unknown) {
		if (httpStatus(e) === 422) return undefined;
		throw e;
	}
}
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Proposals for one repo run one at a time. The branch reset below can't be a compare-and-swap (GitHub's ref API
 * has none), so two concurrent proposals could otherwise reset away each other's commit. One server per data dir
 * (the instance lock) makes an in-process queue enough.
 */
const repoQueue = new KeyedQueue();
export function proposeLearning(
	gh: GitHubPort,
	owner: string,
	repo: string,
	l: { lesson: string; author: string; source: string },
): Promise<string> {
	return repoQueue.run(`${owner}/${repo}`.toLowerCase(), () => propose(gh, owner, repo, l));
}

async function propose(
	gh: GitHubPort,
	owner: string,
	repo: string,
	l: { lesson: string; author: string; source: string },
): Promise<string> {
	const octo = gh instanceof OctokitPort ? gh.octokit : undefined;
	if (!octo) throw new Error("learnings need an Octokit-backed port");
	// model-drafted text: one bounded line, secrets redacted BEFORE anything reaches git history
	const lesson = redactSecrets(l.lesson.replace(/\s+/g, " ").trim());
	if (!lesson) throw new Error("empty lesson");
	if (lesson.length > MAX_LESSON) throw new Error(`lesson longer than ${MAX_LESSON} characters`);
	const repoInfo = (await octo.rest.repos.get({ owner, repo })).data;
	const base = repoInfo.default_branch;
	const ref = (r: string) => orAbsent(octo.rest.git.getRef({ owner, repo, ref: `heads/${r}` }));
	const baseRef = must(await ref(base), `default branch ${base} not found in ${owner}/${repo}`);
	const baseSha = baseRef.data.object.sha;

	// ensure branch; a batch whose PR was closed or merged with nothing pending starts fresh from the default tip
	const branch = await ref(BRANCH);
	if (!branch) {
		await octo.rest.git.createRef({ owner, repo, ref: `refs/heads/${BRANCH}`, sha: baseSha }).catch((e: unknown) => {
			if (httpStatus(e) !== 422) throw e; // 422: a concurrent proposal created it first
		});
	} else {
		const prs = (
			await octo.rest.pulls.list({
				owner,
				repo,
				head: `${owner}:${BRANCH}`,
				state: "all",
				sort: "created",
				direction: "desc",
				per_page: 1,
			})
		).data;
		const last = prs[0];
		// re-read right before resetting: only a branch still exactly at the closed PR's head is reset
		const now = (await ref(BRANCH))?.data.object.sha;
		if (last && last.state === "closed" && last.head.sha === branch.data.object.sha && now === last.head.sha)
			await octo.rest.git.updateRef({
				owner,
				repo,
				ref: `heads/${BRANCH}`,
				sha: baseSha,
				force: true,
			});
	}

	// append (retry once on a concurrent write: re-read the file and its sha)
	for (let attempt = 0; ; attempt++) {
		const rawFile = (await orAbsent(octo.rest.repos.getContent({ owner, repo, path: FILE, ref: BRANCH })))?.data;
		const f = rawFile && !Array.isArray(rawFile) && rawFile.type === "file" ? rawFile : undefined;
		const content = f
			? Buffer.from(f.content, "base64").toString("utf8")
			: "# Team learnings\n\nRules Bumblebee follows in reviews. Edit freely; only merged lines take effect.\n";
		const already = content
			.split("\n")
			.some((x) => norm(x.replace(/^- /, "").replace(/ _\(.*\)_$/, "")) === norm(lesson));
		if (already) break;
		if (content.length > MAX_FILE)
			throw new Error(`${FILE} is over ${MAX_FILE} characters; prune or consolidate it before adding more`);
		const line = `- ${lesson} _(drafted by Bumblebee from @${l.author}'s feedback, [source](${l.source}))_`;
		try {
			await octo.rest.repos.createOrUpdateFileContents({
				owner,
				repo,
				path: FILE,
				branch: BRANCH,
				message: `bumblebee: learning from @${l.author}`,
				content: Buffer.from(`${content.trimEnd()}\n${line}\n`).toString("base64"),
				...(f?.sha ? { sha: f.sha } : {}),
			});
			break;
		} catch (e: unknown) {
			const code = httpStatus(e);
			if (attempt === 0 && (code === 409 || code === 422)) continue;
			throw e;
		}
	}

	// reconcile the PR whenever the branch has pending changes (also after an interrupted earlier proposal)
	const openPr = async () =>
		(
			await octo.rest.pulls.list({
				owner,
				repo,
				head: `${owner}:${BRANCH}`,
				state: "open",
			})
		).data[0];
	const existing = await openPr();
	if (existing) {
		if (existing.base.ref !== base)
			await octo.rest.pulls.update({
				owner,
				repo,
				pull_number: existing.number,
				base,
			});
		return existing.html_url;
	}
	const pr = (
		await orNoDiff(
			octo.rest.pulls.create({
				owner,
				repo,
				head: BRANCH,
				base,
				title: "Bumblebee: team learnings",
				body: "Rules proposed from review discussions, worded by Bumblebee. Review, edit, and merge to make Bumblebee follow them. New learnings are appended to this PR.",
			}),
		)
	)?.data;
	// 422: a concurrent proposal opened it first, or nothing differs from the default branch (already merged)
	return pr?.html_url ?? (await openPr())?.html_url ?? `https://github.com/${owner}/${repo}/blob/${base}/${FILE}`;
}
