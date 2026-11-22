/**
 * Pure GitHub CODEOWNERS parser and gitignore-style path matcher (always fed from the trusted base/default branch).
 * Syntax differs intentionally from `repo-config.ts`'s `globToRegExp`:
 *   - patterns with no `/` (other than an optional trailing `/`) match at any depth;
 *   - a leading `/` or any non-trailing `/` anchors the pattern to the repo root;
 *   - a trailing `/` matches every file beneath that directory;
 *   - last matching rule wins; an entry with zero owners clears ownership;
 *   - catch-all rules (`*`, all-files patterns ending in double-star) are tagged `catchAll: true` so they don't mark every PR as needing human review.
 */

export type CodeownerRule = {
	readonly pattern: string;
	readonly owners: readonly string[];
	readonly catchAll: boolean;
};

const CATCH_ALL = new Set(["*", "/*", "/**", "**", "**/*", "/**/**"]);

function parseLine(rawLine: string): CodeownerRule | undefined {
	const line = rawLine.trim();
	if (!line || line.startsWith("#")) return undefined;

	// Pattern token may contain escaped spaces (`\ `) or escaped `#` (`\#`).
	let pattern = "";
	let i = 0;
	while (i < line.length) {
		const ch = line.charAt(i);
		if (ch === "\\" && i + 1 < line.length) {
			const next = line.charAt(i + 1);
			if (next === " " || next === "#") {
				pattern += next;
				i += 2;
				continue;
			}
		}
		if (ch === " " || ch === "\t") break;
		if (ch === "#") return undefined;
		pattern += ch;
		i++;
	}
	if (!pattern) return undefined;

	const rest = line.slice(i).trim();
	const owners: string[] = [];
	if (rest) {
		for (const tok of rest.split(/\s+/)) {
			if (tok.startsWith("#")) break;
			if (tok) owners.push(tok);
		}
	}

	return {
		pattern,
		owners,
		catchAll: CATCH_ALL.has(pattern),
	};
}

export function parseCodeowners(text: string): CodeownerRule[] {
	const rules: CodeownerRule[] = [];
	for (const line of text.split(/\r?\n/)) {
		const rule = parseLine(line);
		if (rule) rules.push(rule);
	}
	return rules;
}

function globBodyToRegExpSource(glob: string): string {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const prevSlash = i === 0 || glob[i - 1] === "/";
				const nextSlash = glob[i + 2] === "/";
				if (prevSlash && nextSlash) {
					// `/**/` or leading `**/`: matches zero or more directories
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i += 1;
				}
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
		}
	}
	return re;
}

/** Match a repo-relative path against a single CODEOWNERS pattern using GitHub's path matching rules. */
export function matchCodeownerPattern(pattern: string, path: string): boolean {
	const cleanPath = path.replace(/^\/+/, "");
	if (!cleanPath || !pattern) return false;

	const trailingSlash = pattern.endsWith("/");
	const leadingSlash = pattern.startsWith("/");
	let body = leadingSlash ? pattern.slice(1) : pattern;
	if (trailingSlash) body = body.slice(0, -1);
	if (!body) return trailingSlash; // `/` or `/**/` effectively matches everything

	const anchored = leadingSlash || body.includes("/");
	const bodyRe = globBodyToRegExpSource(body);
	const prefix = anchored ? "^" : "(?:^|.*/)";
	const suffix = trailingSlash ? "/.+$" : "(?:/.*)?$";
	return new RegExp(`${prefix}${bodyRe}${suffix}`).test(cleanPath);
}

/**
 * Resolve effective owners for `path` (last matching rule wins). Returns `catchAll: true` only when the winning rule
 * is a repository-wide catch-all pattern (`*`, `**`, etc.).
 */
export function codeownersFor(rules: readonly CodeownerRule[], path: string): { owners: string[]; catchAll: boolean } {
	let matched: CodeownerRule | undefined;
	for (const r of rules) {
		if (matchCodeownerPattern(r.pattern, path)) matched = r;
	}
	if (!matched || matched.owners.length === 0) return { owners: [], catchAll: false };
	return { owners: [...matched.owners], catchAll: matched.catchAll };
}
