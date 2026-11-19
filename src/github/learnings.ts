/**
 * Rolling learnings PR: one branch `bumblebee/learnings` per repo, one open PR; each accepted lesson is appended
 * to `.bumblebee/learnings.md` as a commit. Humans review and merge. Reviews read the file from BASE, so only
 * merged learnings take effect.
 */
import type { GitHubPort } from "./client.ts";

const BRANCH = "bumblebee/learnings";
const FILE = ".bumblebee/learnings.md";

type Raw = { request: (route: string, params?: Record<string, unknown>) => Promise<{ data: any }> };

export async function proposeLearning(
	gh: GitHubPort,
	owner: string,
	repo: string,
	l: { lesson: string; author: string; source: string },
): Promise<string> {
	const octo = (gh as unknown as { octokit?: Raw }).octokit;
	if (!octo) throw new Error("learnings need an Octokit-backed port");
	const repoInfo = (await octo.request("GET /repos/{owner}/{repo}", { owner, repo })).data;
	const base = repoInfo.default_branch as string;
	// ensure branch
	let branchSha: string;
	try {
		branchSha = (await octo.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { owner, repo, ref: `heads/${BRANCH}` }))
			.data.object.sha;
	} catch {
		const baseSha = (
			await octo.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { owner, repo, ref: `heads/${base}` })
		).data.object.sha;
		await octo.request("POST /repos/{owner}/{repo}/git/refs", {
			owner,
			repo,
			ref: `refs/heads/${BRANCH}`,
			sha: baseSha,
		});
		branchSha = baseSha;
	}
	void branchSha;
	// read current file on the branch
	let content = "# Team learnings\n\nRules Bumblebee follows in reviews. Edit freely; only merged lines take effect.\n";
	let fileSha: string | undefined;
	try {
		const f = (
			await octo.request("GET /repos/{owner}/{repo}/contents/{path}", { owner, repo, path: FILE, ref: BRANCH })
		).data;
		content = Buffer.from(f.content, "base64").toString("utf8");
		fileSha = f.sha;
	} catch {
		/* new file */
	}
	const line = `- ${l.lesson.replace(/\n/g, " ").trim()} _(from @${l.author}, [source](${l.source}))_`;
	if (content.includes(l.lesson.trim())) return `https://github.com/${owner}/${repo}/tree/${BRANCH}`;
	const next = `${content.trimEnd()}\n${line}\n`;
	await octo.request("PUT /repos/{owner}/{repo}/contents/{path}", {
		owner,
		repo,
		path: FILE,
		branch: BRANCH,
		message: `bumblebee: learning from @${l.author}`,
		content: Buffer.from(next).toString("base64"),
		...(fileSha ? { sha: fileSha } : {}),
	});
	const open = (
		await octo.request("GET /repos/{owner}/{repo}/pulls", { owner, repo, head: `${owner}:${BRANCH}`, state: "open" })
	).data as { html_url: string }[];
	if (open[0]) return open[0].html_url;
	const pr = (
		await octo.request("POST /repos/{owner}/{repo}/pulls", {
			owner,
			repo,
			head: BRANCH,
			base,
			title: "Bumblebee: team learnings",
			body: "Rules proposed from review discussions. Review, edit, and merge to make Bumblebee follow them. New learnings are appended to this PR.",
		})
	).data as { html_url: string };
	return pr.html_url;
}
