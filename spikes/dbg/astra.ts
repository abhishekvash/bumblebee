import { loadConfig } from "../../src/config/env.ts";
import { devCredentials } from "../../src/dryrun.ts";
import { createBumblebeeModels } from "../../src/models/index.ts";
const m = await createBumblebeeModels(loadConfig({ ...process.env, BB_DATA_DIR: "/tmp/bb-models", BB_CREDENTIALS: devCredentials() }));
await m.refresh?.({ providers: ["openai-codex"] }).catch((e: Error) => console.log("refresh err", e.message));
console.log(m.getModels("openai-codex").map((x) => x.id).join(", "));
