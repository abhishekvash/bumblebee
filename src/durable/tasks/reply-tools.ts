import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { grepTool, listFilesTool, readFileTool } from "../../agents/tools.ts";

export type ReplyOutcome = {
	answer: string;
	classification: "agree" | "false_positive" | "wont_fix" | "question" | "atlas_correction";
	lesson?: string;
};
const sinks = new Map<number, { result?: ReplyOutcome }>();
export function replySink(conversationId: number): { result?: ReplyOutcome } {
	const s: { result?: ReplyOutcome } = {};
	sinks.set(conversationId, s);
	return s;
}

const submitReply = defineTool({
	name: "submit_reply",
	description: "Submit your reply to the developer and classify their message. Call exactly once.",
	parameters: obj({
		answer: str(),
		classification: union([
			lit("agree"),
			lit("false_positive"),
			lit("wont_fix"),
			lit("question"),
			lit("atlas_correction"),
		]),
		lesson: opt(str()),
	}),
	execute: async (args, api) => {
		const s = sinks.get(api.conversationId as number);
		if (s) s.result = args as ReplyOutcome;
		return { output: [{ type: "text", text: "submitted" }], control: { terminate: true } };
	},
});

export const ReplyTools = defineExtension({
	name: "bb.reply",
	tools: [readFileTool, grepTool, listFilesTool, submitReply],
});
