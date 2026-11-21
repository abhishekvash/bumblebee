export type PrKey = string; // "owner/repo#123"

export const prKey = (owner: string, repo: string, number: number): PrKey => `${owner}/${repo}#${number}`;

export function parsePrKey(key: PrKey): { owner: string; repo: string; number: number } {
	const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key);
	if (!m) throw new Error(`bad PR key ${key}`);
	return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}
