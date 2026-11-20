import { loadConfig } from "../../src/config/env.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";

const m = await createBumblebeeModels(
	loadConfig({
		...process.env,
		BB_DATA_DIR: "/tmp/bb-models",
		BB_CREDENTIALS: `${process.env.HOME}/.pi/agent/auth.json`,
	}),
);
await m.refresh({ providers: ["claude-code"] });
for (const p of ["claude-code", "openai-codex"])
	console.log(
		p,
		m
			.getModels(p)
			.map((x) => `${x.id}${x.reasoning ? "" : "(no-reasoning)"}`)
			.join(", "),
	);
const o = m.getModels("claude-code").find((x) => /opus-5-5|opus-5\.5/.test(x.id));
console.log("opus thinking map:", JSON.stringify(o?.thinkingLevelMap ?? null));
