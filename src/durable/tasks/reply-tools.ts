import { z } from "zod";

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
