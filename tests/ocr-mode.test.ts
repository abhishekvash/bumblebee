import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	ensureApiProvider,
	ocrLimit,
	ocrMode,
	ocrPreview,
	ocrReview,
	ocrUsage,
	throttlePause,
} from "../src/review/ocr-review.ts";

/** OCR's mode comes from the environment: an OPENAI_RESPONSES_API_KEY means API mode, whatever OCR's own config says. */
describe("OCR mode", () => {
	const root = mkdtempSync(join(tmpdir(), "bb-ocrmode-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	const log = join(root, "calls.log");
	const bin = join(root, "ocr");
	// records each call's arguments and whether the key reached it, then fails like an unconfigured OCR would
	writeFileSync(bin, `#!/bin/sh\necho "args: $* key: \${OPENAI_RESPONSES_API_KEY:-none}" >> "${log}"\nexit 1\n`);
	chmodSync(bin, 0o755);
	const run = async (apiKey?: string) => {
		writeFileSync(log, "");
		const scratch = join(root, "scratch");
		mkdirSync(scratch, { recursive: true });
		await ocrReview({
			bin,
			worktree: root,
			from: "a".repeat(40),
			to: "b".repeat(40),
			model: "gpt-6.2-sol",
			exclude: [],
			scratch,
			resume: false,
			ocrEnv: apiKey ? { apiKey } : {},
		});
		return readFileSync(log, "utf8");
	};

	it("runs on the API with the key, and on OCR's own login without it", async () => {
		assert.equal(ocrMode({ apiKey: "sk-test" }), "api");
		assert.equal(ocrMode({}), "login");

		const api = await run("sk-test");
		assert.match(api, /--provider openai-responses --model gpt-6\.2-sol/);
		assert.match(api, /key: sk-test/);

		const login = await run();
		assert.doesNotMatch(login, /--provider/);
		assert.match(login, /--model gpt-6\.2-sol/);
		assert.match(login, /key: none/);
	});
	it("declares the openai-responses provider in OCR's home in API mode, keeping the rest of its config", async () => {
		const read = (home: string) =>
			JSON.parse(readFileSync(join(home, ".opencodereview", "config.json"), "utf8")) as Record<string, unknown>;
		// a fresh home: a config declaring only the API provider (the key stays in the environment)
		const fresh = join(root, "home-fresh");
		await ensureApiProvider({ apiKey: "sk-test", home: fresh }, "gpt-6.2-sol");
		assert.deepEqual(read(fresh), {
			provider: "openai-responses",
			providers: { "openai-responses": { model: "gpt-6.2-sol" } },
		});
		assert.doesNotMatch(readFileSync(join(fresh, ".opencodereview", "config.json"), "utf8"), /sk-test/);
		// an existing config keeps its provider and entries; the API one is added
		const kept = join(root, "home-kept");
		mkdirSync(join(kept, ".opencodereview"), { recursive: true });
		writeFileSync(
			join(kept, ".opencodereview", "config.json"),
			JSON.stringify({ provider: "chatgpt", providers: { chatgpt: { model: "x" } }, llm: {} }),
		);
		await ensureApiProvider({ apiKey: "sk-test", home: kept }, "gpt-6.2-sol");
		assert.deepEqual(read(kept), {
			provider: "chatgpt",
			providers: { chatgpt: { model: "x" }, "openai-responses": { model: "gpt-6.2-sol" } },
			llm: {},
		});
		// a config that doesn't parse is left alone (OCR says what's wrong with it)
		const broken = join(root, "home-broken");
		mkdirSync(join(broken, ".opencodereview"), { recursive: true });
		writeFileSync(join(broken, ".opencodereview", "config.json"), "{ not json");
		await ensureApiProvider({ apiKey: "sk-test", home: broken }, "gpt-6.2-sol");
		assert.equal(readFileSync(join(broken, ".opencodereview", "config.json"), "utf8"), "{ not json");
		// the preview (OCR's first call in a review) declares the provider too
		const previewHome = join(root, "home-preview");
		writeFileSync(join(root, "preview-ocr"), "#!/bin/sh\necho '{\"files\":[]}'\n");
		chmodSync(join(root, "preview-ocr"), 0o755);
		mkdirSync(join(root, "scratch-preview"), { recursive: true });
		await ocrPreview({
			bin: join(root, "preview-ocr"),
			worktree: root,
			from: "a".repeat(40),
			to: "b".repeat(40),
			exclude: [],
			scratch: join(root, "scratch-preview"),
			ocrEnv: { apiKey: "sk-test", home: previewHome },
			model: "gpt-6.2-sol",
		}).catch(() => undefined);
		assert.deepEqual(read(previewHome), {
			provider: "openai-responses",
			providers: { "openai-responses": { model: "gpt-6.2-sol" } },
		});
		// login mode never touches OCR's config
		const login = join(root, "home-login");
		await ensureApiProvider({ home: login }, "gpt-6.2-sol");
		assert.throws(() => readFileSync(join(login, ".opencodereview", "config.json")));
	});
});

/** A per-minute rate limit is a pause and a resume; only a real usage limit stops the review. */
describe("OCR limits", () => {
	const TPM =
		'POST "https://api.openai.com/v1/responses": 429 Too Many Requests {"code": "rate_limit_exceeded", "message": "Rate limit reached for gpt-6.2-sol in organization org-x on tokens per min (TPM): Limit 1000000, Used 879001, Requested 147953. Please try again in 1.618s. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing."}';

	it("tells a per-minute rate limit from a usage limit", () => {
		// the hint has a 2s floor (admission's retryAfterHint)
		assert.deepEqual(ocrLimit(TPM, 0), { kind: "throttled", retryInMs: 2000 });
		assert.deepEqual(ocrLimit("429 rate limit, try again in 5s", 0), { kind: "throttled", retryInMs: 5000 });
		// daily caps, and waits longer than the review sits out, are usage limits
		assert.deepEqual(
			ocrLimit(
				"429 Rate limit reached for gpt-6.2-sol on requests per day (RPD): Limit 10000. Please try again in 8m38.4s.",
			),
			{ kind: "quota" },
		);
		assert.deepEqual(ocrLimit("429 rate limit reached. Please try again in 8m38s."), { kind: "quota" });
		// a file path is not a limit
		assert.equal(ocrLimit('{"status":"partial","note":"src/rate-limit.ts"}'), undefined);
		assert.deepEqual(ocrLimit("Error: usage limit reached for this model"), { kind: "quota" });
		assert.deepEqual(ocrLimit('{"code":"insufficient_quota","message":"You exceeded your current quota"}'), {
			kind: "quota",
		});
		assert.equal(ocrLimit("ocr: stubbed out"), undefined);
		// the Codex backend's snake_case usage limit is a usage limit, not a per-minute pause
		assert.deepEqual(ocrLimit('429 {"error":{"type":"usage_limit_reached","resets_in_seconds":3600}}'), {
			kind: "quota",
		});
		// twice what was asked, at least 15s, longer each time, at most 2 min
		assert.equal(throttlePause(1618, 0), 15_000);
		assert.equal(throttlePause(20_000, 1), 80_000);
		assert.equal(throttlePause(undefined, 5), 120_000);
	});

	it("resumes OCR's session after a per-minute rate limit, and takes the partial result if it keeps happening", async () => {
		const root = mkdtempSync(join(tmpdir(), "bb-ocrlimit-"));
		try {
			const bin = join(root, "ocr");
			const count = join(root, "count");
			const from = "a".repeat(40);
			const to = "b".repeat(40);
			const comment = (line: number) =>
				`{"path":"src/a.ts","start_line":${line},"end_line":${line},"severity":"medium","content":"c${line}"}`;
			// `session list` shows one resumable session; review call n: throttled until `ok` calls have passed
			const script = (okAt: number) =>
				`#!/bin/sh
if [ "$1" = "session" ]; then
  echo '[{"session_id":"s1","diff_from":"${from}","diff_to":"${to}","model":"gpt-6.2-sol","completed_files":3,"end_time":"0001-01-01T00:00:00Z","aborted":true}]'
  exit 0
fi
n=$(cat "${count}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${count}"
echo "args: $*" >> "${root}/calls.log"
if [ $n -ge ${okAt} ]; then
  echo '{"status":"complete","comments":[${comment(1)},${comment(2)}]}'
else
  echo '${TPM.replace(/'/g, "")}' >&2
  echo '{"status":"partial","comments":[${comment(1)}]}'
fi
`;
			const run = async (okAt: number) => {
				writeFileSync(bin, script(okAt));
				chmodSync(bin, 0o755);
				writeFileSync(count, "0");
				writeFileSync(join(root, "calls.log"), "");
				mkdirSync(join(root, "scratch"), { recursive: true });
				return ocrReview({
					bin,
					worktree: root,
					from,
					to,
					model: "gpt-6.2-sol",
					exclude: [],
					scratch: join(root, "scratch"),
					resume: false,
					ocrEnv: {},
					pause: () => 5,
				});
			};
			// throttled once, then the resume completes
			const ok = await run(2);
			assert.equal(ok.status, "done", JSON.stringify(ok));
			assert.equal(ok.quota, undefined);
			assert.equal(ok.throttled, undefined);
			assert.equal(ok.resumedFrom, "s1");
			assert.match(readFileSync(join(root, "calls.log"), "utf8"), /--resume s1/);
			assert.equal(ok.findings.length, 2);
			// throttled every time: the partial result after 3 resumes, as a coverage note, never a stop
			const partial = await run(99);
			assert.equal(partial.status, "partial");
			assert.equal(partial.quota, undefined);
			assert.equal(partial.throttled, undefined);
			assert.match(partial.detail ?? "", /\(rate limited per minute\) \(tried again 3×\)/);
			assert.equal(partial.throttledOut, true, "not kept for another run");
			assert.equal(readFileSync(count, "utf8").trim(), "4");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("runs OCR again after a per-minute rate limit that hit before any file finished (nothing to resume)", async () => {
		const root = mkdtempSync(join(tmpdir(), "bb-ocrlimit0-"));
		try {
			const bin = join(root, "ocr");
			const count = join(root, "count");
			writeFileSync(count, "0");
			writeFileSync(
				bin,
				`#!/bin/sh
if [ "$1" = "session" ]; then echo '[]'; exit 0; fi
n=$(cat "${count}"); n=$((n+1)); echo $n > "${count}"
echo "args: $*" >> "${root}/calls.log"
if [ $n -ge 2 ]; then echo '{"status":"complete","comments":[]}'; else echo "429 Rate limit reached on tokens per min. Please try again in 1.5s." >&2; exit 1; fi
`,
			);
			chmodSync(bin, 0o755);
			mkdirSync(join(root, "scratch"), { recursive: true });
			const r = await ocrReview({
				bin,
				worktree: root,
				from: "a".repeat(40),
				to: "b".repeat(40),
				model: "gpt-6.2-sol",
				exclude: [],
				scratch: join(root, "scratch"),
				resume: false,
				ocrEnv: {},
				pause: () => 5,
			});
			assert.equal(r.status, "done", JSON.stringify(r));
			assert.equal(readFileSync(count, "utf8").trim(), "2");
			assert.doesNotMatch(readFileSync(join(root, "calls.log"), "utf8"), /--resume/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("sums OCR's token usage, split for a price, over the sessions of this run's range", async () => {
		const root = mkdtempSync(join(tmpdir(), "bb-ocrusage-"));
		try {
			const from = "a".repeat(40);
			const to = "b".repeat(40);
			const call = (prompt: number, cached: number | undefined, out: number) =>
				JSON.stringify({
					type: "llm_response",
					usage: {
						prompt_tokens: prompt,
						completion_tokens: out,
						...(cached !== undefined ? { cache_read_tokens: cached } : {}),
					},
				});
			// two sessions of this run (a rerun after a rate limit), one of an older run, one of another range
			const log = (name: string, lines: string[]) => {
				writeFileSync(join(root, name), `${lines.join("\n")}\n`);
				return join(root, name);
			};
			const now = Date.now();
			const iso = (ms: number) => new Date(ms).toISOString();
			const sessions = [
				{
					session_id: "s1",
					diff_from: from,
					diff_to: to,
					start_time: iso(now),
					file_path: log("s1.jsonl", [
						JSON.stringify({ type: "llm_request", messages: [] }),
						call(1000, 800, 50),
						"not json",
						call(500, undefined, 20),
					]),
				},
				{
					session_id: "s2",
					diff_from: from,
					diff_to: to,
					start_time: iso(now + 1000),
					file_path: log("s2.jsonl", [call(200, 100, 10)]),
				},
				{
					session_id: "old",
					diff_from: from,
					diff_to: to,
					start_time: iso(now - 3600_000),
					file_path: log("old.jsonl", [call(9999, 0, 9999)]),
				},
				{
					session_id: "other",
					diff_from: to,
					diff_to: from,
					start_time: iso(now),
					file_path: log("other.jsonl", [call(9999, 0, 9999)]),
				},
				{
					session_id: "gone",
					diff_from: from,
					diff_to: to,
					start_time: iso(now),
					file_path: join(root, "missing.jsonl"),
				},
			];
			writeFileSync(join(root, "sessions.json"), JSON.stringify(sessions));
			const bin = join(root, "ocr");
			writeFileSync(
				bin,
				`#!/bin/sh\nif [ "$1" = "session" ]; then cat "${join(root, "sessions.json")}"; exit 0; fi\nexit 1\n`,
			);
			chmodSync(bin, 0o755);
			assert.deepEqual(await ocrUsage(bin, root, from, to, now, {}), { input: 800, cacheRead: 900, output: 80 });
			assert.equal(await ocrUsage(bin, root, from, "c".repeat(40), now, {}), undefined, "no session of that range");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
