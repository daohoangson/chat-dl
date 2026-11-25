import * as v from "valibot";

const index = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const tool = {
	index,
	id: v.string(),
	name: v.string(),
};

export const conversationSchema = v.object({
	id: v.string(),
	title: v.optional(v.string()),
	workspaceUris: v.optional(v.array(v.string())),
	lastModifiedTime: v.optional(v.string()),
	parentId: v.optional(v.string()),
	steps: v.array(
		v.variant("type", [
			v.object({ index, type: v.literal("user"), text: v.string() }),
			v.object({ index, type: v.literal("assistant"), text: v.string() }),
			v.object({ ...tool, type: v.literal("tool_call"), input: v.string() }),
			v.object({ ...tool, type: v.literal("tool_result"), output: v.string() }),
		]),
	),
});

export type AntigravityConversation = v.InferOutput<typeof conversationSchema>;
export type AntigravityStep = AntigravityConversation["steps"][number];
