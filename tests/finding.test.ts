import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Finding, fingerprint, isDeterministic, originKey } from "../src/core/finding.ts";

describe("finding identity & fingerprinting", () => {
	it("produces stable golden fingerprints for deterministic scanner findings", () => {
		const f: Finding = {
			origin: { kind: "scanner", tool: "opengrep" },
			rule: "bumblebee.blocking.sql-concat",
			path: "src/db.ts",
			startLine: 12,
			endLine: 12,
			severity: "high",
			title: "SQL concatenation",
			body: "Use parameterized queries.",
			anchorText: "  db.query('SELECT * FROM users WHERE id = ' + id)  ",
			blocking: true,
		};
		const fp = fingerprint(f);
		assert.equal(fp.length, 16);
		// line shifts and whitespace reformatting keep identity
		assert.equal(
			fingerprint({
				...f,
				startLine: 99,
				endLine: 99,
				title: "Different title ignored for deterministic",
				anchorText: "db.query('SELECT * FROM users WHERE id = ' + id)",
			}),
			fp,
		);
		// case changes ARE distinct for deterministic anchors (`eval(X)` != `eval(x)`)
		assert.notEqual(
			fingerprint({
				...f,
				anchorText: "db.query('select * from users where id = ' + id)",
			}),
			fp,
		);
		// golden vector pinned across refactors
		assert.equal(fp, "42ff50e955d39793");
	});

	it("produces stable golden fingerprints for AI findings and preserves identity across fpTitle rewrites", () => {
		const raw: Finding = {
			origin: { kind: "ai", reviewer: "ocr" },
			rule: "correctness",
			path: "src/auth.ts",
			startLine: 40,
			endLine: 45,
			severity: "high",
			title: "Token expiry check uses seconds instead of milliseconds",
			body: "Date.now() returns ms.",
			anchorText: "if (token.exp < Date.now())",
		};
		const fp = fingerprint(raw);
		// case-insensitive for AI findings
		assert.equal(
			fingerprint({
				...raw,
				title: "  TOKEN EXPIRY CHECK USES SECONDS INSTEAD OF MILLISECONDS ",
				anchorText: "IF (TOKEN.EXP < DATE.NOW())",
			}),
			fp,
		);
		// verifier rewrite stores original title in meta.fpTitle to keep the same fingerprint
		assert.equal(
			fingerprint({
				...raw,
				title: "Rewritten clearer title by Opus verifier",
				meta: { fpTitle: raw.title, verify: "confirmed" },
			}),
			fp,
		);
		// without fpTitle, changing the title changes the AI fingerprint
		assert.notEqual(fingerprint({ ...raw, title: "Rewritten clearer title by Opus verifier" }), fp);
		// golden vector pinned across refactors
		assert.equal(fp, "0843c2b8cec5d803");
	});

	it("falls back to startLine when anchorText is absent", () => {
		const f: Finding = {
			origin: { kind: "check", check: "no-raw-sql", deterministic: false },
			rule: "no-raw-sql",
			path: "src/a.ts",
			startLine: 7,
			endLine: 8,
			severity: "medium",
			title: "Raw SQL",
			body: "Avoid raw SQL.",
		};
		assert.notEqual(fingerprint(f), fingerprint({ ...f, startLine: 8 }));
	});

	it("classifies deterministic origins and builds origin keys", () => {
		assert.equal(isDeterministic({ origin: { kind: "scanner", tool: "osv" } } as Finding), true);
		assert.equal(isDeterministic({ origin: { kind: "check", check: "x", deterministic: true } } as Finding), true);
		assert.equal(isDeterministic({ origin: { kind: "check", check: "x", deterministic: false } } as Finding), false);
		assert.equal(isDeterministic({ origin: { kind: "ai", reviewer: "ocr" } } as Finding), false);
		assert.equal(isDeterministic({ origin: { kind: "design" } } as Finding), false);

		assert.equal(originKey({ kind: "scanner", tool: "osv" }), "scanner:osv");
		assert.equal(originKey({ kind: "ai", reviewer: "hunt" }), "ai:hunt");
		assert.equal(originKey({ kind: "check", check: "sql", deterministic: true }), "check:sql");
		assert.equal(originKey({ kind: "design" }), "design");
	});
});
