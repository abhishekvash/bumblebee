import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { bool, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { z } from "zod";
import { grepTool, listFilesTool, readFileTool } from "../../agents/tools.ts";
import { isRecord } from "../../core/errors.ts";
import { services } from "../../runtime.ts";
import type { AnyRuntime } from "../util.ts";

export const ReplyOutcomeSchema = z.object({
	answer: z.string(),
	classification: z.enum(["agree", "false_positive", "wont_fix", "question"]),
	agrees_false_positive: z.boolean().optional(),
	finding: z.string().optional(),
	lesson: z.string().optional(),
});

export type ReplyOutcome = {
	answer: string;
	classification: "agree" | "false_positive" | "wont_fix" | "question";
	/** The model's own verdict on a `false_positive` dispute; only `true` lets a reply suppress an AI finding. */
	agrees_false_positive?: boolean;
	/** Grouped threads: the fingerprint of the finding the developer is talking about (one of the thread's). */
	finding?: string;
	lesson?: string;
};

export function toReplyOutcome(parsed: z.infer<typeof ReplyOutcomeSchema>): ReplyOutcome {
	return {
		answer: parsed.answer,
		classification: parsed.classification,
		...(parsed.agrees_false_positive !== undefined ? { agrees_false_positive: parsed.agrees_false_positive } : {}),
		...(parsed.finding !== undefined ? { finding: parsed.finding } : {}),
		...(parsed.lesson !== undefined ? { lesson: parsed.lesson } : {}),
	};
}

const sinks = new Map<ConversationId, { result?: ReplyOutcome }>();
export function replySink(conversationId: ConversationId): { result?: ReplyOutcome } {
	const s: { result?: ReplyOutcome } = {};
	sinks.set(conversationId, s);
	return s;
}
export function dropReplySink(conversationId: ConversationId): void {
	sinks.delete(conversationId);
}

/**
 * The submit_reply arguments recorded in the conversation, newest first. Used after a restart, when the durable
 * submission already completed and the tool (which fills the in-memory sink) does not run again.
 */
export async function recoverReply(
	runtime: AnyRuntime,
	convId: ConversationId,
	context: Context,
): Promise<ReplyOutcome | undefined> {
	const view = await runtime.context(convId, context).catch(() => undefined);
	for (const m of [...(view?.messages ?? [])].reverse()) {
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content) {
			if (!isRecord(c) || c.type !== "toolCall" || c.name !== "submit_reply") continue;
			const parsed = ReplyOutcomeSchema.safeParse(c.arguments);
			if (parsed.success) return toReplyOutcome(parsed.data);
		}
	}
	return undefined;
}

const submitReply = defineTool({
	name: "submit_reply",
	description: "Submit your reply to the developer and classify their message. Call exactly once.",
	parameters: obj({
		answer: str(),
		classification: union([lit("agree"), lit("false_positive"), lit("wont_fix"), lit("question")]),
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
		const s = sinks.get(api.conversationId);
		const parsed = ReplyOutcomeSchema.safeParse(args);
		if (!parsed.success) {
			services().log.warn({ err: parsed.error.message }, "submit_reply schema drift");
			return { output: [{ type: "text", text: `invalid reply payload: ${parsed.error.message}` }] };
		}
		if (s) s.result = toReplyOutcome(parsed.data);
		return { output: [{ type: "text", text: "submitted" }], control: { terminate: true } };
	},
});

export const ReplyTools = defineExtension({
	name: "bb.reply",
	tools: [readFileTool, grepTool, listFilesTool, submitReply],
});
