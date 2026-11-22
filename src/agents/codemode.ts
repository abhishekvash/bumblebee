/**
 * Code mode for reviewer-style subagents: the model writes one JavaScript snippet that batches read_file / grep /
 * list_files calls (QuickJS sandbox, durable journal: a restart resumes the script without redoing finished calls).
 * Fewer model turns means fewer claude -p restarts on the Claude Code route and less history re-sent.
 * Reporting tools (report_findings, submit_verdicts) stay direct model tools, so the answer is a validated call.
 */
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { services } from "../runtime.ts";
import { grepTool, listFilesTool, readFileTool } from "./tools.ts";

export const REVIEWER_CODEMODE = createCodemodeExtension({
	sandbox: new CodemodeSandbox({ memoryLimitBytes: 128 * 1024 * 1024 }),
	models: false,
	inlineBudget: 1500,
});

export const codemodeEnabled = (): boolean => services().config.pipeline.codemode;

/** Model-facing filter when code mode is on: hide the read tools from the model (scripts still call them). */
export const CODEMODE_MODEL_TOOLS = { remove: [readFileTool, grepTool, listFilesTool] };

export const CODEMODE_HINT = `

## Reading code
You read the repository only through the \`codemode\` tool: a JavaScript snippet that calls \`tools.read_file\`,
\`tools.grep\` and \`tools.list_files\` and prints what you need with \`text()\`. Batch aggressively: one script does
every read for a step, in parallel with \`Promise.all\`. Never write a script with a single call when you already know
you need more. For example, to check several locations at once:

    const spots = [["src/a.ts", 100, 140], ["src/b.ts", 10, 60]];
    const out = await Promise.all(spots.map(([path, s, e]) => tools.read_file({ path, startLine: s, endLine: e })));
    out.forEach((o, i) => text("== " + spots[i][0] + "\\n" + o));

Call your reporting tool directly, not from a script.`;
