import { execFileSync } from "node:child_process";
import { AnchorMap } from "../../src/github/diff.ts";

const diff = execFileSync(
	"git",
	[
		"-C",
		"/tmp/bb-dry1/mirrors/abhishekvash_bumblebee-sandbox.git",
		"diff",
		"-M",
		"main..7af9d275a05808406b788a485820647e021b2f60",
	],
	{ encoding: "utf8" },
);
const m = AnchorMap.fromDiff(diff);
console.log(m.changedPaths());
console.log(m.anchor("src/app.ts", 6, 6), m.anchor("src/secret.ts", 2, 2));
