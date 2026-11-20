import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
const p = openaiCodexProvider() as any;
console.log(Object.keys(p), Object.getPrototypeOf(p) === Object.prototype, typeof p.getAllModels, typeof p.refreshModels);
