import { must } from "./must.ts";

export type PrKey = `${string}/${string}#${number}`;

export const prKey = (owner: string, repo: string, number: number): PrKey => `${owner}/${repo}#${number}`;

const PR_KEY_RE = /^([^/]+)\/([^#]+)#(\d+)$/;

export function isPrKey(value: string): value is PrKey {
	return PR_KEY_RE.test(value);
}

export function parsePrKey(key: PrKey): { owner: string; repo: string; number: number } {
	const m = PR_KEY_RE.exec(key);
	if (!m) throw new Error(`bad PR key ${key}`);
	return {
		owner: must(m[1], `missing owner in PR key ${key}`),
		repo: must(m[2], `missing repo in PR key ${key}`),
		number: Number(must(m[3], `missing number in PR key ${key}`)),
	};
}
