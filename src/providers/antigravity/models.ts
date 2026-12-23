import * as v from "valibot";

const index = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const attachmentSchema = v.object({
	label: v.string(),
	name: v.optional(v.string()),
	path: v.optional(v.string()),
});
const step = {
	index,
	timestamp: v.optional(v.string()),
	attachments: v.optional(v.array(attachmentSchema)),
};
const tool = {
	...step,
	id: v.string(),
	name: v.string(),
};
const model = { model: v.optional(v.string()) };
const usageSchema = v.object({
	inputTokens: index,
	outputTokens: index,
	cacheReadTokens: index,
	cacheWriteTokens: index,
	reasoningTokens: index,
});
const costSchema = v.object({
	usd: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0))),
	excludedModels: v.array(v.string()),
});
const childSchema = v.object({
	id: v.string(),
	parentId: v.optional(v.string()),
	title: v.optional(v.string()),
	prompt: v.optional(v.string()),
	response: v.optional(v.string()),
});
const warningSchema = v.object({
	sessionId: v.string(),
	index: v.optional(index),
	message: v.string(),
});

export const conversationSchema = v.object({
	id: v.string(),
	title: v.optional(v.string()),
	workspaceUris: v.optional(v.array(v.string())),
	createdAt: v.optional(v.string()),
	lastModifiedTime: v.optional(v.string()),
	parentId: v.optional(v.string()),
	usage: v.optional(usageSchema),
	estimatedCost: v.optional(costSchema),
	children: v.optional(v.array(childSchema)),
	warnings: v.optional(v.array(warningSchema)),
	steps: v.array(
		v.variant("type", [
			v.object({ ...step, type: v.literal("user"), text: v.string() }),
			v.object({
				...step,
				...model,
				type: v.literal("assistant"),
				text: v.string(),
			}),
			v.object({
				...step,
				...model,
				type: v.literal("reasoning"),
				text: v.string(),
			}),
			v.object({ ...step, type: v.literal("checkpoint"), text: v.string() }),
			v.object({ ...step, type: v.literal("error"), text: v.string() }),
			v.object({ ...tool, type: v.literal("tool_call"), input: v.string() }),
			v.object({ ...tool, type: v.literal("tool_result"), output: v.string() }),
		]),
	),
});

export type AntigravityConversation = v.InferOutput<typeof conversationSchema>;
export type AntigravityStep = AntigravityConversation["steps"][number];
export type AntigravityAttachment = v.InferOutput<typeof attachmentSchema>;
export type AntigravityUsage = v.InferOutput<typeof usageSchema>;
export type AntigravityCost = v.InferOutput<typeof costSchema>;
export type AntigravityChild = v.InferOutput<typeof childSchema>;
export type AntigravityWarning = v.InferOutput<typeof warningSchema>;
