import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codeownersFor, matchCodeownerPattern, parseCodeowners } from "../src/review/codeowners.ts";

describe("CODEOWNERS parser & matcher", () => {
	it("follows GitHub gitignore-style path matching and last-match-wins semantics", () => {
		const raw = [
			"# Repo-wide fallback",
			"* @org/everyone",
			"*.ts @org/ts-team",
			"/src/auth/ @org/security @alice",
			"/src/auth/public.ts",
			"docs/*.md @org/docs",
			"migrations/** @org/dba",
		].join("\n");
		const rules = parseCodeowners(raw);

		assert.deepEqual(codeownersFor(rules, "README.txt"), {
			owners: ["@org/everyone"],
			catchAll: true,
		});
		assert.deepEqual(codeownersFor(rules, "packages/a/index.ts"), {
			owners: ["@org/ts-team"],
			catchAll: false,
		});
		assert.deepEqual(codeownersFor(rules, "src/auth/session.ts"), {
			owners: ["@org/security", "@alice"],
			catchAll: false,
		});
		// Empty owners clears ownership
		assert.deepEqual(codeownersFor(rules, "src/auth/public.ts"), {
			owners: [],
			catchAll: false,
		});
		// `docs/*.md` matches only direct children of root docs/
		assert.equal(matchCodeownerPattern("docs/*.md", "docs/setup.md"), true);
		assert.equal(matchCodeownerPattern("docs/*.md", "docs/sub/setup.md"), false);
		assert.equal(matchCodeownerPattern("docs/*.md", "pkg/docs/setup.md"), false);
		// Escaped spaces in filenames
		const escaped = parseCodeowners("my\\ docs/ @org/writers");
		assert.deepEqual(codeownersFor(escaped, "my docs/a.md"), {
			owners: ["@org/writers"],
			catchAll: false,
		});

		// Directory patterns WITHOUT trailing slash match files beneath them without matching sibling prefixes (M-B)
		const noSlash = parseCodeowners("/apps/github @org/gh\nsrc/payments @org/billing\n");
		assert.deepEqual(codeownersFor(noSlash, "apps/github/index.ts"), {
			owners: ["@org/gh"],
			catchAll: false,
		});
		assert.deepEqual(codeownersFor(noSlash, "apps/github/nested/a.ts"), {
			owners: ["@org/gh"],
			catchAll: false,
		});
		assert.deepEqual(codeownersFor(noSlash, "apps/github2/a.ts"), { owners: [], catchAll: false });
		assert.deepEqual(codeownersFor(noSlash, "src/payments/charge.ts"), {
			owners: ["@org/billing"],
			catchAll: false,
		});
		assert.deepEqual(codeownersFor(noSlash, "src/payments2/charge.ts"), { owners: [], catchAll: false });
	});
});
