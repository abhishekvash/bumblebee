import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { PrStateDoc } from "../../src/durable/docs.ts";
import { route } from "../../src/durable/router.ts";
import { setServices } from "../../src/runtime.ts";
import { openHarness } from "../../src/server.ts";

setServices({ settings: { maxReviews: 1, paused: true, debounceMs: 0 } } as never);
const h = await openHarness(new MemoryStorage(), createModels() as never);
await route(
	h,
	"d1",
	{
		type: "pr",
		action: "opened",
		snap: {
			installationId: 0,
			pr: "a/b#1",
			owner: "a",
			repo: "b",
			number: 1,
			headSha: "x",
			baseSha: "y",
			baseRef: "main",
			author: "u",
			authorIsBot: false,
			draft: false,
			title: "t",
			body: "",
		},
	},
	{ maxReviews: 1, paused: false },
	ctx,
);
console.log(JSON.stringify(await h.snapshot(PrStateDoc, "a/b#1", ctx)));
console.log((await h.inspect(ctx)).tasks.map((t) => [t.record.kind, JSON.stringify(t.record.input)]));
await h.close(ctx);
