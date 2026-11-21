import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { grepTool, listFilesTool, readFileTool } from "../../agents/tools.ts";

export type ReplyOutcome = {
	answer: string;
	classification: "agree" | "false_positive" | "wont_fix" | "question" | "atlas_correction";
	/** The model's own verdict on a `false_positive` dispute; only `true` lets a reply suppress an AI finding. */
	agrees_false_positive?: boolean;
	/** Grouped threads: the fingerprint of the finding the developer is talking about (one of the thread's). */
	finding?: string;
	lesson?: string;
};
const sinks = new Map<number, { result?: ReplyOutcome }>();
export function replySink(conversationId: number): { result?: ReplyOutcome } {
	const s: { result?: ReplyOutcome } = {};
	sinks.set(conversationId, s);
	return s;
}
export function dropReplySink(conversationId: number): void {
	sinks.delete(conversationId);
}

const CLASSIFICATIONS = new Set(["agree", "false_positive", "wont_fix", "question", "atlas_correction"]);

/**
 * The submit_reply arguments recorded in the conversation, newest first. Used after a restart, when the durable
 * submission already completed and the tool (which fills the in-memory sink) does not run again.
 */
export async function recoverReply(
	// biome-ignore lint/suspicious/noExplicitAny: runtime generics
	runtime: any,
	convId: ConversationId,
	context: Context,
): Promise<ReplyOutcome | undefined> {
	const view = (await runtime.context(convId, context).catch(() => undefined)) as
		| { messages: readonly { role: string; content?: unknown }[] }
		| undefined;
	for (const m of [...(view?.messages ?? [])].reverse()) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content as { type?: string; name?: string; arguments?: Record<string, unknown> }[]) {
			const a = c.arguments;
			if (c.type !== "toolCall" || c.name !== "submit_reply" || !a) continue;
			if (typeof a.answer !== "string" || !CLASSIFICATIONS.has(a.classification as string)) continue;
			return {
				answer: a.answer,
				classification: a.classification as ReplyOutcome["classification"],
				...(typeof a.agrees_false_positive === "boolean" ? { agrees_false_positive: a.agrees_false_positive } : {}),
				...(typeof a.finding === "string" ? { finding: a.finding } : {}),
				...(typeof a.lesson === "string" ? { lesson: a.lesson } : {}),
			};
		}
	}
	return undefined;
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
		agrees_false_positive: opt(
			bool({
				description:
					"For false_positive only: true if, after reading the code, you agree the finding is wrong; false if it stands.",
			}),
		),
		finding: opt(
			str({
				description:
					"Only when the thread lists several findings: the fingerprint (fp) of the one the developer's message is about.",
			}),
		),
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
