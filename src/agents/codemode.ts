/**
 * Code mode for reviewers: the model writes one JavaScript snippet that batches read_file / grep / list_files
 * calls (QuickJS sandbox, durable journal: a restart resumes the script without redoing finished calls).
 * Fewer model turns → fewer claude -p restarts on the Claude Code route and less history re-sent.
 * `report_findings` stays a direct model tool so the final answer is a normal, validated tool call.
 */
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { grepTool, listFilesTool, readFileTool } from "./tools.ts";

export const REVIEWER_CODEMODE = createCodemodeExtension({
	sandbox: new CodemodeSandbox({ memoryLimitBytes: 128 * 1024 * 1024 }),
	models: false,
	inlineBudget: 1500,
});

export const codemodeEnabled = (): boolean => process.env.BB_CODEMODE !== "0";

/** Model-facing filter when code mode is on: hide the read tools from the model (scripts still call them). */
export const CODEMODE_MODEL_TOOLS = { remove: [readFileTool, grepTool, listFilesTool] };

export const CODEMODE_HINT = `\n\n## Exploring the code
Use the \`codemode\` tool to explore: write one script that does all the reads/greps you need for a step at once, e.g.
\`const [a, b] = await Promise.all([tools.read_file({path: "x.ts"}), tools.grep({pattern: "fooBar"})]); text(a); text(b);\`
Batch generously (5–15 calls per script) and print only what you need. Then call \`report_findings\` directly.`;
