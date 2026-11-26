/**
 * What the files of a change are about, for the people who own them: the hunter's few-word topic of each batch it read,
 * and "N images in dir/" for the rest. Model text and PR paths: renderers treat the result as untrusted
 * (src/review/render.ts `plainText`); Merge Confidence never reads it.
 */
import { IMAGE_FILE } from "../core/files.ts";

/** What a batch of files changes, in a few words (the hunter's `topic`). */
export type PathTopic = { readonly paths: readonly string[]; readonly topic: string };

/**
 * `paths` as topics a reviewer can scan: the topic of the batch each was read in, most files first; a path no topic
 * covers (an image, a file no reviewer read) is counted by kind and directory instead ("12 images in web-app/public/").
 */
export function reviewTopics(paths: readonly string[], topics: readonly PathTopic[]): string[] {
	const topicOf = new Map<string, string>();
	for (const t of topics) for (const p of t.paths) if (!topicOf.has(p)) topicOf.set(p, t.topic);
	const named = new Map<string, number>();
	const rest = new Map<string, number>();
	for (const p of paths) {
		const t = topicOf.get(p);
		if (t) named.set(t, (named.get(t) ?? 0) + 1);
		else {
			// a path is the PR's: one line, no backticks (renderers still treat it as untrusted text)
			const dir = (p.includes("/") ? `${p.slice(0, p.lastIndexOf("/"))}/` : "./")
				// oxlint-disable-next-line no-control-regex -- removing control characters is the point
				.replace(/[\s\x00-\x1f\x7f]+/g, " ")
				.replace(/`/g, "'");
			const key = `${IMAGE_FILE.test(p) ? "image" : "file"}\0${dir}`;
			rest.set(key, (rest.get(key) ?? 0) + 1);
		}
	}
	const byCount = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	return [
		...byCount(named).map(([t]) => t),
		...byCount(rest).map(([key, n]) => {
			const [kind, dir] = key.split("\0");
			return `${n} ${kind}${n === 1 ? "" : "s"} in ${dir}`;
		}),
	];
}
