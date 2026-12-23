import * as v from "valibot";

const inputTextContentSchema = v.object({
	type: v.literal("input_text"),
	text: v.string(),
});

const outputTextContentSchema = v.object({
	type: v.literal("output_text"),
	text: v.string(),
});

const inputImageContentSchema = v.object({
	type: v.literal("input_image"),
	image_url: v.string(),
});

const messageContentSchema = v.array(
	v.variant("type", [
		inputTextContentSchema,
		outputTextContentSchema,
		inputImageContentSchema,
	]),
);

export type MessageContent = v.InferOutput<typeof messageContentSchema>[number];
export type RichContent = v.InferOutput<typeof messageContentSchema>;

const messagePayloadSchema = v.looseObject({
	type: v.literal("message"),
	role: v.string(),
	content: v.union([messageContentSchema, v.string()]),
});

export type MessagePayload = v.InferOutput<typeof messagePayloadSchema>;

const reasoningSummaryItemSchema = v.looseObject({
	type: v.string(),
	text: v.optional(v.string()),
});

const reasoningPayloadSchema = v.looseObject({
	type: v.literal("reasoning"),
	summary: v.optional(v.array(reasoningSummaryItemSchema)),
	content: v.optional(v.union([v.string(), v.null(), v.unknown()])),
	encrypted_content: v.optional(v.string()),
});

export type ReasoningPayload = v.InferOutput<typeof reasoningPayloadSchema>;

const functionCallPayloadSchema = v.looseObject({
	type: v.literal("function_call"),
	name: v.string(),
	arguments: v.string(),
	call_id: v.string(),
});

export type FunctionCallPayload = v.InferOutput<
	typeof functionCallPayloadSchema
>;

const functionCallOutputPayloadSchema = v.looseObject({
	type: v.literal("function_call_output"),
	id: v.optional(v.string()),
	// Absent on codex_app-namespaced delegation outputs (e.g.
	// send_message_to_thread), which have no matching tool call to key off —
	// `id` is used as the fallback key for those.
	call_id: v.optional(v.string()),
	output: v.union([v.string(), messageContentSchema]),
});

export type FunctionCallOutputPayload = v.InferOutput<
	typeof functionCallOutputPayloadSchema
>;

const customToolCallPayloadSchema = v.looseObject({
	type: v.literal("custom_tool_call"),
	status: v.optional(v.string()),
	call_id: v.string(),
	name: v.string(),
	input: v.string(),
});

export type CustomToolCallPayload = v.InferOutput<
	typeof customToolCallPayloadSchema
>;

const customToolCallOutputPayloadSchema = v.looseObject({
	type: v.literal("custom_tool_call_output"),
	call_id: v.string(),
	output: v.union([v.string(), messageContentSchema]),
});

export type CustomToolCallOutputPayload = v.InferOutput<
	typeof customToolCallOutputPayloadSchema
>;
export type ToolOutput = v.InferOutput<
	typeof functionCallOutputPayloadSchema
>["output"];

const webSearchCallPayloadSchema = v.looseObject({
	type: v.literal("web_search_call"),
	status: v.optional(v.string()),
	action: v.optional(v.unknown()),
});

export type WebSearchCallPayload = v.InferOutput<
	typeof webSearchCallPayloadSchema
>;

const ghostSnapshotPayloadSchema = v.looseObject({
	type: v.literal("ghost_snapshot"),
	ghost_commit: v.optional(v.unknown()),
});

export type GhostSnapshotPayload = v.InferOutput<
	typeof ghostSnapshotPayloadSchema
>;

const toolSearchCallPayloadSchema = v.looseObject({
	type: v.literal("tool_search_call"),
	call_id: v.string(),
	status: v.optional(v.string()),
	execution: v.optional(v.string()),
	arguments: v.optional(v.unknown()),
});

export type ToolSearchCallPayload = v.InferOutput<
	typeof toolSearchCallPayloadSchema
>;

const toolSearchOutputPayloadSchema = v.looseObject({
	type: v.literal("tool_search_output"),
	call_id: v.string(),
	status: v.optional(v.string()),
	execution: v.optional(v.string()),
	tools: v.optional(v.array(v.unknown())),
});

export type ToolSearchOutputPayload = v.InferOutput<
	typeof toolSearchOutputPayloadSchema
>;

// A history-compaction marker; content is opaquely encrypted, nothing to render.
const compactionPayloadSchema = v.looseObject({
	type: v.literal("compaction"),
	id: v.optional(v.string()),
	encrypted_content: v.optional(v.string()),
});

export type CompactionPayload = v.InferOutput<typeof compactionPayloadSchema>;

// Dynamically injected tool definitions are transcript metadata, not content.
const additionalToolsPayloadSchema = v.looseObject({
	type: v.literal("additional_tools"),
});

const agentMessagePayloadSchema = v.looseObject({
	type: v.literal("agent_message"),
	author: v.string(),
	recipient: v.string(),
	content: v.array(
		v.variant("type", [
			inputTextContentSchema,
			v.looseObject({
				type: v.literal("encrypted_content"),
				encrypted_content: v.string(),
			}),
		]),
	),
});

export const responseItemPayloadSchema = v.variant("type", [
	additionalToolsPayloadSchema,
	v.looseObject({ type: v.literal("configuration_update") }),
	messagePayloadSchema,
	reasoningPayloadSchema,
	functionCallPayloadSchema,
	functionCallOutputPayloadSchema,
	customToolCallPayloadSchema,
	customToolCallOutputPayloadSchema,
	webSearchCallPayloadSchema,
	ghostSnapshotPayloadSchema,
	toolSearchCallPayloadSchema,
	toolSearchOutputPayloadSchema,
	agentMessagePayloadSchema,
	compactionPayloadSchema,
]);

export type ResponseItemPayload = v.InferOutput<
	typeof responseItemPayloadSchema
>;

const responseItemLineSchema = v.looseObject({
	type: v.literal("response_item"),
	timestamp: v.optional(v.string()),
	payload: responseItemPayloadSchema,
});

export type ResponseItemLine = v.InferOutput<typeof responseItemLineSchema>;

const tokenUsageSchema = v.looseObject({
	input_tokens: v.optional(v.number()),
	cached_input_tokens: v.optional(v.number()),
	cache_write_tokens: v.optional(v.number()),
	output_tokens: v.optional(v.number()),
	reasoning_output_tokens: v.optional(v.number()),
	total_tokens: v.optional(v.number()),
});

const tokenCountInfoSchema = v.looseObject({
	total_token_usage: v.optional(tokenUsageSchema),
	last_token_usage: v.optional(tokenUsageSchema),
	model_context_window: v.optional(v.number()),
});

const tokenCountPayloadSchema = v.looseObject({
	type: v.literal("token_count"),
	info: v.optional(v.union([tokenCountInfoSchema, v.null()])),
	rate_limits: v.optional(v.unknown()),
});

const subAgentActivityPayloadSchema = v.looseObject({
	type: v.literal("sub_agent_activity"),
	event_id: v.string(),
	occurred_at_ms: v.number(),
	agent_thread_id: v.string(),
	agent_path: v.string(),
	kind: v.string(),
});

const eventMsgPayloadSchema = v.variant("type", [
	tokenCountPayloadSchema,
	subAgentActivityPayloadSchema,
	v.looseObject({ type: v.literal("agent_message") }),
	v.looseObject({ type: v.literal("agent_reasoning") }),
	v.looseObject({ type: v.literal("context_compacted") }),
	v.looseObject({ type: v.literal("entered_review_mode") }),
	v.looseObject({ type: v.literal("error") }),
	v.looseObject({ type: v.literal("exec_command_end") }),
	v.looseObject({ type: v.literal("exited_review_mode") }),
	v.looseObject({ type: v.literal("item_completed") }),
	v.looseObject({ type: v.literal("mcp_tool_call_end") }),
	v.looseObject({ type: v.literal("patch_apply_end") }),
	v.looseObject({ type: v.literal("raw_response_completed") }),
	v.looseObject({ type: v.literal("task_complete") }),
	v.looseObject({
		type: v.literal("task_started"),
		turn_id: v.optional(v.unknown()),
	}),
	v.looseObject({ type: v.literal("thread_goal_updated") }),
	v.looseObject({ type: v.literal("thread_settings_applied") }),
	v.looseObject({ type: v.literal("thread_name_updated") }),
	v.looseObject({ type: v.literal("thread_rolled_back") }),
	v.looseObject({ type: v.literal("turn_aborted") }),
	v.looseObject({ type: v.literal("user_message") }),
	v.looseObject({ type: v.literal("view_image_tool_call") }),
	v.looseObject({ type: v.literal("web_search_end") }),
]);

const eventMsgLineSchema = v.looseObject({
	type: v.literal("event_msg"),
	timestamp: v.optional(v.string()),
	payload: eventMsgPayloadSchema,
});

export type EventMsgLine = v.InferOutput<typeof eventMsgLineSchema>;
export type TokenUsage = v.InferOutput<typeof tokenUsageSchema>;
export type TokenCountInfo = v.InferOutput<typeof tokenCountInfoSchema>;

const turnContextLineSchema = v.looseObject({
	type: v.literal("turn_context"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({
		cwd: v.optional(v.string()),
		model: v.optional(v.string()),
		turn_id: v.optional(v.unknown()),
	}),
});

export type TurnContextLine = v.InferOutput<typeof turnContextLineSchema>;

const sessionMetaLineSchema = v.looseObject({
	type: v.literal("session_meta"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({
		id: v.optional(v.string()),
		forked_from_id: v.optional(v.unknown()),
	}),
});

export type SessionMetaLine = v.InferOutput<typeof sessionMetaLineSchema>;

const compactedLineSchema = v.looseObject({
	type: v.literal("compacted"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({
		message: v.optional(v.string()),
		replacement_history: v.optional(v.array(v.unknown())),
	}),
});

export type CompactedLine = v.InferOutput<typeof compactedLineSchema>;

const worldStateLineSchema = v.looseObject({
	type: v.literal("world_state"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({
		full: v.optional(v.boolean()),
		state: v.optional(v.unknown()),
	}),
});

export type WorldStateLine = v.InferOutput<typeof worldStateLineSchema>;

const interAgentCommunicationMetadataLineSchema = v.looseObject({
	type: v.literal("inter_agent_communication_metadata"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({
		trigger_turn: v.boolean(),
	}),
});

export type InterAgentCommunicationMetadataLine = v.InferOutput<
	typeof interAgentCommunicationMetadataLineSchema
>;

const tokenUsageRecordLineSchema = v.looseObject({
	type: v.literal("token_usage_record"),
	timestamp: v.optional(v.string()),
	payload: v.looseObject({}),
});

export type TokenUsageRecordLine = v.InferOutput<
	typeof tokenUsageRecordLineSchema
>;

export const codexCliLineSchema = v.variant("type", [
	responseItemLineSchema,
	eventMsgLineSchema,
	turnContextLineSchema,
	sessionMetaLineSchema,
	compactedLineSchema,
	worldStateLineSchema,
	interAgentCommunicationMetadataLineSchema,
	tokenUsageRecordLineSchema,
]);

export type CodexCliLine = v.InferOutput<typeof codexCliLineSchema>;

export function isResponseItemLine(
	line: CodexCliLine,
): line is ResponseItemLine {
	return line.type === "response_item";
}

export function isEventMsgLine(line: CodexCliLine): line is EventMsgLine {
	return line.type === "event_msg";
}

export function isTurnContextLine(line: CodexCliLine): line is TurnContextLine {
	return line.type === "turn_context";
}

export function isMessagePayload(
	payload: ResponseItemPayload,
): payload is MessagePayload {
	return payload.type === "message";
}

export function isFunctionCallPayload(
	payload: ResponseItemPayload,
): payload is FunctionCallPayload {
	return payload.type === "function_call";
}

export function isFunctionCallOutputPayload(
	payload: ResponseItemPayload,
): payload is FunctionCallOutputPayload {
	return payload.type === "function_call_output";
}

export function isCustomToolCallPayload(
	payload: ResponseItemPayload,
): payload is CustomToolCallPayload {
	return payload.type === "custom_tool_call";
}

export function isCustomToolCallOutputPayload(
	payload: ResponseItemPayload,
): payload is CustomToolCallOutputPayload {
	return payload.type === "custom_tool_call_output";
}

export function isReasoningPayload(
	payload: ResponseItemPayload,
): payload is ReasoningPayload {
	return payload.type === "reasoning";
}

export function isWebSearchCallPayload(
	payload: ResponseItemPayload,
): payload is WebSearchCallPayload {
	return payload.type === "web_search_call";
}
