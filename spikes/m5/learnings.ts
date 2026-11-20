/** Rolling learnings PR on the sandbox: two lessons → one branch, one PR, two lines; duplicate lesson is a no-op. */
import { execFileSync } from "node:child_process";
import { tokenPort } from "../../src/github/client.ts";
import { proposeLearning } from "../../src/github/learnings.ts";

const gh = tokenPort(execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim());
const a = await proposeLearning(gh, "abhishekvash", "bumblebee-sandbox", {
	lesson:
		"Prices in src/ are integer cents; float math on them is fine when multiplied by ratios and rounded at checkout.",
	author: "abhishekvash",
	source: "https://github.com/abhishekvash/bumblebee-sandbox/pull/5",
});
const b = await proposeLearning(gh, "abhishekvash", "bumblebee-sandbox", {
	lesson: "console.log is allowed in scripts/ only.",
	author: "abhishekvash",
	source: "https://github.com/abhishekvash/bumblebee-sandbox/pull/5",
});
const c = await proposeLearning(gh, "abhishekvash", "bumblebee-sandbox", {
	lesson: "console.log is allowed in scripts/ only.",
	author: "abhishekvash",
	source: "x",
});
console.log(a, b, c);
const file = execFileSync(
	"gh",
	[
		"api",
		"repos/abhishekvash/bumblebee-sandbox/contents/.bumblebee/learnings.md?ref=bumblebee/learnings",
		"--jq",
		".content",
	],
	{ encoding: "utf8" },
);
const text = Buffer.from(file, "base64").toString();
const prs = JSON.parse(
	execFileSync(
		"gh",
		["pr", "list", "-R", "abhishekvash/bumblebee-sandbox", "--head", "bumblebee/learnings", "--json", "number"],
		{ encoding: "utf8" },
	),
);
console.log(`${prs.length === 1 && a === b ? "PASS" : "FAIL"} one rolling PR (${prs.length})`);
console.log(`${(text.match(/^- /gm) ?? []).length === 2 ? "PASS" : "FAIL"} two lessons, duplicate skipped`);
console.log(text);
