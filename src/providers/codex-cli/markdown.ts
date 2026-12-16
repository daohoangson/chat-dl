import { markdownAnchor } from "../../common/forks";
import { formatCodeBlock, formatToolInput } from "../../common/markdown";
import type { ProtectText } from "../../common/secrets";
import { turnAnchors } from "./forks";
import type {
	CodexCliLine,
	MessageContent,
	MessagePayload,
	ReasoningPayload,
	TokenUsage,
	ToolOutput,
	WebSearchCallPayload,
} from "./models";
import {
	isCustomToolCallOutputPayload,
	isCustomToolCallPayload,
	isEventMsgLine,
	isFunctionCallOutputPayload,
	isFunctionCallPayload,
	isMessagePayload,
	isReasoningPayload,
	isResponseItemLine,
	isTurnContextLine,
	isWebSearchCallPayload,
} from "./models";

import { findScriptCommands } from "./script-commands";

type Sender = "human" | "assistant" | null;

interface RenderContext {
	protect?: ProtectText | undefined;
	skipToolOutputs?: boolean | undefined;
	markdown: string[];
	lastSender: Sender;
	lastModel: string | null;
	currentModel: string | null;
	lastUserTimestamp: string | null;
	lastAssistantTimestamp: string | null;
	toolOutputs: Map<string, ToolOutput>;
	renderedOutputs: Set<string>;
	usage: UsageStats;
	usageCost: number | null;
	usageModelLabels: string[];
	usageUnpricedModels: string[];
	includedSubagents: number;
}

const MAX_OUTPUT_LINES = 200;
const PREVIEW_OUTPUT_LINES = 120;

interface UsageStats {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	totalTokens: number;
}

interface PricingInfo {
	modelLabel: string;
	input: number;
	cacheRead: number;
	cacheWrite?: number;
	output: number;
	longContextThreshold?: number;
	longContextInputMultiplier?: number;
	longContextOutputMultiplier?: number;
	note?: string;
}

export interface RenderOptions {
	protect?: ProtectText | undefined;
	skipToolOutputs?: boolean | undefined;
	rootSessionId?: string;
	subagentSessions?: RenderSubagentSession[];
	includeUsageSummary?: boolean;
	forkNotice?: string | undefined;
	anchors?: ReadonlySet<string>;
}

export interface RenderSubagentSession {
	id: string;
	parentId: string | null;
	agentNickname: string | undefined;
	agentRole: string | undefined;
	lines: CodexCliLine[];
	forkNotice?: string | undefined;
}

export function renderFromLines(
	lines: CodexCliLine[],
	options?: RenderOptions,
): string {
	const subagentSessions = options?.subagentSessions ?? [];
	const usage = collectUsage([
		lines,
		...subagentSessions.map((session) => session.lines),
	]);
	const ctx: RenderContext = {
		protect: options?.protect,
		skipToolOutputs: options?.skipToolOutputs,
		markdown: options?.forkNotice ? [options.forkNotice] : [],
		lastSender: null,
		lastModel: null,
		currentModel: null,
		lastUserTimestamp: null,
		lastAssistantTimestamp: null,
		toolOutputs: new Map(),
		renderedOutputs: new Set(),
		usage: usage.stats,
		usageCost: usage.cost,
		usageModelLabels: usage.modelLabels,
		usageUnpricedModels: usage.unpricedModels,
		includedSubagents: subagentSessions.length,
	};

	// First pass: collect tool outputs
	for (const line of lines) {
		if (!isResponseItemLine(line)) continue;
		const payload = line.payload;
		if (isFunctionCallOutputPayload(payload)) {
			const key = payload.call_id ?? payload.id;
			if (key) ctx.toolOutputs.set(key, payload.output);
		} else if (isCustomToolCallOutputPayload(payload)) {
			ctx.toolOutputs.set(payload.call_id, payload.output);
		}
	}

	const anchors = options?.anchors?.size ? turnAnchors(lines) : undefined;
	// Second pass: render in order
	for (const line of lines) {
		if (isTurnContextLine(line)) {
			if (line.payload.model) {
				ctx.currentModel = line.payload.model;
			}
			continue;
		}

		if (!isResponseItemLine(line)) continue;
		const anchor = anchors?.get(line);
		if (anchor && options?.anchors?.has(anchor)) {
			ctx.markdown.push(markdownAnchor(anchor));
		}
		const payload = line.payload;

		if (isMessagePayload(payload)) {
			renderMessage(ctx, payload, line.timestamp);
			continue;
		}

		if (isReasoningPayload(payload)) {
			renderReasoning(ctx, payload, line.timestamp);
			continue;
		}

		if (isFunctionCallPayload(payload)) {
			renderToolCall(
				ctx,
				payload.name,
				payload.arguments,
				payload.call_id,
				line.timestamp,
			);
			continue;
		}

		if (isCustomToolCallPayload(payload)) {
			renderToolCall(
				ctx,
				payload.name,
				payload.input,
				payload.call_id,
				line.timestamp,
				true,
			);
			continue;
		}

		if (isFunctionCallOutputPayload(payload)) {
			const key = payload.call_id ?? payload.id;
			if (key)
				renderToolOutputIfNeeded(ctx, key, payload.output, line.timestamp);
			continue;
		}

		if (isCustomToolCallOutputPayload(payload)) {
			renderToolOutputIfNeeded(
				ctx,
				payload.call_id,
				payload.output,
				line.timestamp,
			);
			continue;
		}

		if (isWebSearchCallPayload(payload)) {
			renderWebSearchCall(ctx, payload, line.timestamp);
		}
	}

	renderTurnRuntime(ctx);
	renderSubagentSessions(ctx, options?.rootSessionId, subagentSessions);
	if (options?.includeUsageSummary !== false) {
		renderUsageSummary(ctx);
	}

	return ctx.markdown.join("\n\n");
}

function renderSubagentSessions(
	ctx: RenderContext,
	rootSessionId: string | undefined,
	sessions: RenderSubagentSession[],
): void {
	if (!rootSessionId || sessions.length === 0) return;
	const childrenByParent = new Map<string, RenderSubagentSession[]>();
	for (const session of sessions) {
		if (!session.parentId) continue;
		const children = childrenByParent.get(session.parentId) ?? [];
		children.push(session);
		childrenByParent.set(session.parentId, children);
	}

	renderSubagentChildren(ctx, rootSessionId, childrenByParent, new Set());
}

function renderSubagentChildren(
	ctx: RenderContext,
	parentId: string,
	childrenByParent: Map<string, RenderSubagentSession[]>,
	seenIds: Set<string>,
): void {
	for (const session of childrenByParent.get(parentId) ?? []) {
		if (seenIds.has(session.id)) continue;
		seenIds.add(session.id);
		const label = session.agentNickname
			? `Subagent: ${session.agentNickname}${session.agentRole ? ` (${session.agentRole})` : ""}`
			: `Subagent: ${session.id}`;
		ctx.markdown.push(`<details><summary>${escapeHtml(label)}</summary>`);
		if (session.forkNotice) ctx.markdown.push(session.forkNotice);
		// Render the sub-agent minimally — its prompt and final response only,
		// not the full transcript. Its token usage is still counted via
		// collectUsage over subagentSessions.
		const { prompt, response } = extractSubagentSummary(
			session.lines,
			ctx.protect,
		);
		if (prompt) {
			ctx.markdown.push("**Prompt:**");
			ctx.markdown.push(prompt);
		}
		if (response) {
			ctx.markdown.push("**Response:**");
			ctx.markdown.push(response);
		}
		renderSubagentChildren(ctx, session.id, childrenByParent, seenIds);
		ctx.markdown.push("</details>");
	}
}

// Extract a sub-agent session's prompt (all user asks, with injected preamble
// stripped) and final response (last assistant message). Used to render
// sub-agents minimally instead of dumping their full transcript. The first user
// message is typically pure environment preamble that cleans to empty; the real
// task(s) arrive in later user turns, so collect every non-empty one.
function extractSubagentSummary(
	lines: CodexCliLine[],
	protect?: ProtectText,
): {
	prompt: string | null;
	response: string | null;
} {
	const prompts: string[] = [];
	let response: string | null = null;

	for (const line of lines) {
		if (!isResponseItemLine(line)) continue;
		const payload = line.payload;
		if (!isMessagePayload(payload)) continue;

		const text = extractMessageText(payload).trim();
		if (!text) continue;

		if (payload.role === "user") {
			const cleaned = cleanUserContent(text).trim();
			if (cleaned) prompts.push(protect?.(cleaned, "human message") ?? cleaned);
		} else if (payload.role === "assistant") {
			response = text;
		}
	}

	return {
		prompt: prompts.length > 0 ? prompts.join("\n\n") : null,
		response,
	};
}

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function renderMessage(
	ctx: RenderContext,
	payload: MessagePayload,
	timestamp?: string,
): void {
	const role = payload.role;
	const contentText = extractMessageText(payload);
	if (!contentText.trim()) return;

	if (role === "assistant") {
		ensureAssistantHeader(ctx);
		noteAssistantTimestamp(ctx, timestamp);
		ctx.markdown.push(contentText.trim());
		return;
	}

	if (role === "user") {
		const cleanContent = cleanUserContent(contentText);
		if (!cleanContent.trim()) return;
		ensureHumanHeader(ctx, timestamp);
		if (timestamp) {
			ctx.lastUserTimestamp = timestamp;
		}
		ctx.markdown.push(
			ctx.protect?.(cleanContent, "human message") ?? cleanContent,
		);
	}
}

function renderReasoning(
	ctx: RenderContext,
	payload: ReasoningPayload,
	timestamp?: string,
): void {
	const summaryText = payload.summary
		?.map((item) => item.text)
		.filter((text): text is string => Boolean(text?.trim()))
		.join("\n\n");

	if (!summaryText) return;

	ensureAssistantHeader(ctx);
	noteAssistantTimestamp(ctx, timestamp);
	ctx.markdown.push("<details><summary>Reasoning</summary>");
	ctx.markdown.push(summaryText.trim());
	ctx.markdown.push("</details>");
}

function renderToolCall(
	ctx: RenderContext,
	name: string,
	rawArgs: string,
	callId: string,
	timestamp?: string,
	custom = false,
): void {
	ensureAssistantHeader(ctx);
	noteAssistantTimestamp(ctx, timestamp);
	ctx.markdown.push(`## Tool: ${name}`);

	const shellArgs = !custom ? formatShellArguments(name, rawArgs) : null;
	const commands = custom && name === "exec" ? findScriptCommands(rawArgs) : [];
	if (commands.length) {
		ctx.markdown.push("**Shell commands in script:**");
		for (const command of commands)
			ctx.markdown.push(formatToolInput(command, "bash"));
	} else if (shellArgs) {
		ctx.markdown.push(formatToolInput(shellArgs.command, "bash"));
		if (shellArgs.metadata)
			ctx.markdown.push(formatToolInput(shellArgs.metadata, "json"));
	} else {
		const formattedArgs = formatArguments(rawArgs, custom && name === "exec");
		if (formattedArgs) {
			ctx.markdown.push(
				formatToolInput(formattedArgs.text, formattedArgs.language),
			);
		}
	}

	const output = ctx.toolOutputs.get(callId);
	if (output) {
		renderToolOutput(ctx, output);
		ctx.renderedOutputs.add(callId);
	}
}

function renderToolOutputIfNeeded(
	ctx: RenderContext,
	callId: string,
	output: ToolOutput,
	timestamp?: string,
): void {
	if (ctx.skipToolOutputs || ctx.renderedOutputs.has(callId)) return;
	ensureAssistantHeader(ctx);
	noteAssistantTimestamp(ctx, timestamp);
	ctx.markdown.push("## Tool Output");
	renderToolOutput(ctx, output);
	ctx.renderedOutputs.add(callId);
}

function renderToolOutput(ctx: RenderContext, output: ToolOutput): void {
	if (ctx.skipToolOutputs) return;
	if (typeof output === "string") {
		const formattedOutput = formatOutput(output);
		if (!formattedOutput) return;
		ctx.markdown.push("### Output");
		const formatted = formatCodeBlock(
			formattedOutput.text,
			formattedOutput.language,
		);
		ctx.markdown.push(
			ctx.protect?.(formatted, "tool output", output) ?? formatted,
		);
		return;
	}

	const renderedOutput = output
		.map(formatMessageContentItem)
		.filter(Boolean)
		.join("\n\n");
	if (!renderedOutput.trim()) return;
	ctx.markdown.push("### Output");
	ctx.markdown.push(
		ctx.protect?.(renderedOutput, "tool output") ?? renderedOutput,
	);
}

function renderWebSearchCall(
	ctx: RenderContext,
	payload: WebSearchCallPayload,
	timestamp?: string,
): void {
	ensureAssistantHeader(ctx);
	noteAssistantTimestamp(ctx, timestamp);
	const statusSuffix = payload.status ? ` (${payload.status})` : "";
	ctx.markdown.push(`## Web Search${statusSuffix}`);
	if (payload.action) {
		const formatted = formatJsonLike(payload.action);
		ctx.markdown.push(formatCodeBlock(formatted.text, formatted.language));
	}
}

function emptyUsageStats(): UsageStats {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cachedInputTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		totalTokens: 0,
	};
}

interface UsageAggregation {
	stats: UsageStats;
	cost: number | null;
	modelLabels: string[];
	unpricedModels: string[];
}

// Cost completeness is tracked per model, not as one global flag: a single
// session (or subagent) on an unrecognized model — e.g. an internal
// auto-review pass — used to null out the entire estimate even when the vast
// majority of usage was on a well-priced model. Now that usage is excluded
// from the total individually, with the excluded model(s) surfaced as a
// caveat instead.
function collectUsage(lineGroups: CodexCliLine[][]): UsageAggregation {
	const stats = emptyUsageStats();
	const modelLabels = new Set<string>();
	const unpricedModels = new Set<string>();
	let cost = 0;
	let hasPricedUsage = false;

	for (const lines of lineGroups) {
		const session = collectSessionUsage(lines);
		addUsageStats(stats, session.stats);
		if (!hasUsage(session.stats)) continue;

		const pricing = getPricing(session.model);
		if (!pricing) {
			unpricedModels.add(session.model ?? "unknown model");
			continue;
		}
		hasPricedUsage = true;
		modelLabels.add(pricing.modelLabel);
		const billableUsages =
			session.requestUsages.length > 0
				? session.requestUsages
				: [session.stats];
		for (const usage of billableUsages) {
			cost += calculateUsageCost(usage, pricing);
		}
	}

	return {
		stats,
		cost: hasPricedUsage ? cost : null,
		modelLabels: [...modelLabels],
		unpricedModels: [...unpricedModels],
	};
}

function collectSessionUsage(lines: CodexCliLine[]): {
	stats: UsageStats;
	model: string | null;
	requestUsages: UsageStats[];
} {
	const usageFromLastEvents = emptyUsageStats();
	let usageFromTotals: UsageStats | null = null;
	let previousTotal = emptyUsageStats();
	const seenTotals = new Set<string>();
	const requestUsages: UsageStats[] = [];
	let model: string | null = null;

	for (const line of lines) {
		if (isTurnContextLine(line) && line.payload.model) {
			model = line.payload.model;
		}
		if (!isEventMsgLine(line) || line.payload.type !== "token_count") {
			continue;
		}
		const info = line.payload.info;
		if (!info || info === null || typeof info !== "object") continue;

		const totalUsage = (info as { total_token_usage?: TokenUsage })
			.total_token_usage;
		if (totalUsage) {
			const currentTotal = toUsageStats(totalUsage);
			usageFromTotals = currentTotal;
			const signature = usageSignature(currentTotal);
			if (!seenTotals.has(signature)) {
				seenTotals.add(signature);
				requestUsages.push(subtractUsageStats(currentTotal, previousTotal));
				previousTotal = currentTotal;
			}
			continue;
		}

		const lastUsage = (info as { last_token_usage?: TokenUsage })
			.last_token_usage;
		if (lastUsage) {
			addUsage(usageFromLastEvents, lastUsage);
			requestUsages.push(toUsageStats(lastUsage));
		}
	}

	return {
		stats: usageFromTotals ?? usageFromLastEvents,
		model,
		requestUsages,
	};
}

function usageSignature(usage: UsageStats): string {
	return [
		usage.inputTokens,
		usage.outputTokens,
		usage.cachedInputTokens,
		usage.cacheWriteTokens,
		usage.reasoningTokens,
		usage.totalTokens,
	].join(":");
}

function subtractUsageStats(
	current: UsageStats,
	previous: UsageStats,
): UsageStats {
	return {
		inputTokens: Math.max(current.inputTokens - previous.inputTokens, 0),
		outputTokens: Math.max(current.outputTokens - previous.outputTokens, 0),
		cachedInputTokens: Math.max(
			current.cachedInputTokens - previous.cachedInputTokens,
			0,
		),
		cacheWriteTokens: Math.max(
			current.cacheWriteTokens - previous.cacheWriteTokens,
			0,
		),
		reasoningTokens: Math.max(
			current.reasoningTokens - previous.reasoningTokens,
			0,
		),
		totalTokens: Math.max(current.totalTokens - previous.totalTokens, 0),
	};
}

function toUsageStats(usage: TokenUsage): UsageStats {
	return {
		inputTokens: usage.input_tokens ?? 0,
		outputTokens: usage.output_tokens ?? 0,
		cachedInputTokens: usage.cached_input_tokens ?? 0,
		cacheWriteTokens: usage.cache_write_tokens ?? 0,
		reasoningTokens: usage.reasoning_output_tokens ?? 0,
		totalTokens: usage.total_tokens ?? 0,
	};
}

function addUsage(target: UsageStats, usage: TokenUsage): void {
	target.inputTokens += usage.input_tokens ?? 0;
	target.outputTokens += usage.output_tokens ?? 0;
	target.cachedInputTokens += usage.cached_input_tokens ?? 0;
	target.cacheWriteTokens += usage.cache_write_tokens ?? 0;
	target.reasoningTokens += usage.reasoning_output_tokens ?? 0;
	target.totalTokens += usage.total_tokens ?? 0;
}

function addUsageStats(target: UsageStats, usage: UsageStats): void {
	target.inputTokens += usage.inputTokens;
	target.outputTokens += usage.outputTokens;
	target.cachedInputTokens += usage.cachedInputTokens;
	target.cacheWriteTokens += usage.cacheWriteTokens;
	target.reasoningTokens += usage.reasoningTokens;
	target.totalTokens += usage.totalTokens;
}

function hasUsage(usage: UsageStats): boolean {
	return (
		usage.inputTokens > 0 ||
		usage.outputTokens > 0 ||
		usage.cachedInputTokens > 0 ||
		usage.cacheWriteTokens > 0 ||
		usage.reasoningTokens > 0 ||
		usage.totalTokens > 0
	);
}

function calculateUsageCost(usage: UsageStats, pricing: PricingInfo): number {
	const uncachedInputTokens = Math.max(
		usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens,
		0,
	);
	const isLongContext =
		pricing.longContextThreshold !== undefined &&
		usage.inputTokens > pricing.longContextThreshold;
	const inputMultiplier = isLongContext
		? (pricing.longContextInputMultiplier ?? 1)
		: 1;
	const outputMultiplier = isLongContext
		? (pricing.longContextOutputMultiplier ?? 1)
		: 1;
	return (
		((uncachedInputTokens * pricing.input +
			usage.cachedInputTokens * pricing.cacheRead +
			usage.cacheWriteTokens * (pricing.cacheWrite ?? pricing.input)) *
			inputMultiplier +
			usage.outputTokens * pricing.output * outputMultiplier) /
		1_000_000
	);
}

function renderUsageSummary(ctx: RenderContext): void {
	const usage = ctx.usage;

	if (!hasUsage(usage)) return;

	ctx.markdown.push("---");
	ctx.markdown.push("## Usage Summary");

	const lines = [
		`- **Input tokens:** ${formatNumber(usage.inputTokens)}`,
		`- **Output tokens:** ${formatNumber(usage.outputTokens)}`,
	];

	if (usage.cachedInputTokens > 0) {
		lines.push(
			`- **Cached input tokens:** ${formatNumber(usage.cachedInputTokens)}`,
		);
	}

	if (usage.cacheWriteTokens > 0) {
		lines.push(
			`- **Cache write tokens:** ${formatNumber(usage.cacheWriteTokens)}`,
		);
	}

	if (usage.reasoningTokens > 0) {
		lines.push(
			`- **Reasoning tokens:** ${formatNumber(usage.reasoningTokens)}`,
		);
	}

	if (usage.totalTokens > 0) {
		lines.push(`- **Total tokens:** ${formatNumber(usage.totalTokens)}`);
	}

	if (ctx.includedSubagents > 0) {
		lines.push(
			`- **Included subagent sessions:** ${formatNumber(ctx.includedSubagents)}`,
		);
	}

	if (ctx.usageCost !== null) {
		const modelLabel =
			ctx.usageModelLabels.length === 1
				? ctx.usageModelLabels[0]
				: "mixed models";
		const caveat =
			ctx.usageUnpricedModels.length > 0
				? ` — excludes usage on ${ctx.usageUnpricedModels.join(", ")}`
				: "";
		lines.push(
			`- **Estimated cost:** $${ctx.usageCost.toFixed(2)} (${modelLabel}${caveat})`,
		);
	} else if (ctx.usageUnpricedModels.length > 0) {
		lines.push(
			`- **Estimated cost:** unavailable (unpriced model: ${ctx.usageUnpricedModels.join(", ")})`,
		);
	}

	ctx.markdown.push(lines.join("\n"));

	if (usage.reasoningTokens > 0) {
		ctx.markdown.push(
			"*Reasoning tokens are included in output tokens and billed at the output rate.*",
		);
	}
}

function formatNumber(value: number): string {
	return value.toLocaleString();
}

const longContext272k = {
	longContextThreshold: 272_000,
	longContextInputMultiplier: 2,
	longContextOutputMultiplier: 1.5,
};

// Standard OpenAI API rates per million tokens. Cache writes use 30-minute
// retention when present. https://models.dev/providers/openai/
const modelRates = new Map<string, Omit<PricingInfo, "modelLabel">>([
	[
		"gpt-6.3-astra",
		{
			input: 8,
			cacheRead: 0.4,
			cacheWrite: 10,
			output: 40,
			...longContext272k,
		},
	],
	[
		"gpt-6.2-astra",
		{
			input: 8,
			cacheRead: 0.4,
			cacheWrite: 10,
			output: 40,
			...longContext272k,
		},
	],
	[
		"gpt-6.2-sol",
		{
			input: 2,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			output: 10,
			...longContext272k,
		},
	],
	[
		"gpt-6.1-terra",
		{
			input: 1,
			cacheRead: 0.05,
			cacheWrite: 1.25,
			output: 5,
			...longContext272k,
		},
	],
	[
		"gpt-6.1-sol",
		{
			input: 2,
			cacheRead: 0.1,
			cacheWrite: 2.5,
			output: 10,
			...longContext272k,
		},
	],
	[
		"gpt-6-astra",
		{
			input: 10,
			cacheRead: 1,
			cacheWrite: 12.5,
			output: 50,
			...longContext272k,
		},
	],
	[
		"gpt-6-sol",
		{
			input: 2,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			output: 10,
			...longContext272k,
		},
	],
	[
		"gpt-6-luna",
		{
			input: 0.1,
			cacheRead: 0.01,
			cacheWrite: 0.125,
			output: 0.5,
			...longContext272k,
		},
	],
	[
		"gpt-5.6-sol",
		{
			input: 5,
			cacheRead: 0.5,
			cacheWrite: 6.25,
			output: 30,
			...longContext272k,
		},
	],
	[
		"gpt-5.6-terra",
		{
			input: 2,
			cacheRead: 0.2,
			cacheWrite: 2.5,
			output: 12,
			...longContext272k,
		},
	],
	[
		"gpt-5.6-luna",
		{
			input: 0.2,
			cacheRead: 0.02,
			cacheWrite: 0.25,
			output: 1.2,
			...longContext272k,
		},
	],
	[
		"gpt-5.5-pro",
		{ input: 30, cacheRead: 30, output: 180, ...longContext272k },
	],
	["gpt-5.5", { input: 5, cacheRead: 0.5, output: 30, ...longContext272k }],
	[
		"gpt-5.4-pro",
		{ input: 30, cacheRead: 30, output: 180, ...longContext272k },
	],
	["gpt-5.4", { input: 2.5, cacheRead: 0.25, output: 15, ...longContext272k }],
	["gpt-5.4-mini", { input: 0.75, cacheRead: 0.075, output: 4.5 }],
	["gpt-5.4-nano", { input: 0.2, cacheRead: 0.02, output: 1.25 }],
	["gpt-5.3-codex", { input: 1.75, cacheRead: 0.175, output: 14 }],
	["gpt-5.2-pro", { input: 21, cacheRead: 21, output: 168 }],
	["gpt-5.2-codex", { input: 1.75, cacheRead: 0.175, output: 14 }],
	["gpt-5.2", { input: 1.75, cacheRead: 0.175, output: 14 }],
	["gpt-5.1-codex-max", { input: 1.25, cacheRead: 0.125, output: 10 }],
	["gpt-5.1-codex-mini", { input: 0.25, cacheRead: 0.025, output: 2 }],
	["gpt-5.1-codex", { input: 1.25, cacheRead: 0.125, output: 10 }],
	["gpt-5.1", { input: 1.25, cacheRead: 0.125, output: 10 }],
	["gpt-5-pro", { input: 15, cacheRead: 15, output: 120 }],
	["gpt-5-codex", { input: 1.25, cacheRead: 0.125, output: 10 }],
	["gpt-5-mini", { input: 0.25, cacheRead: 0.025, output: 2 }],
	["gpt-5-nano", { input: 0.05, cacheRead: 0.005, output: 0.4 }],
	["gpt-5", { input: 1.25, cacheRead: 0.125, output: 10 }],
]);

function getPricing(model: string | null): PricingInfo | null {
	if (!model) return null;
	const normalized = model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "");
	const modelLabel = normalized === "gpt-5.6" ? "gpt-5.6-sol" : normalized;
	const rates = modelRates.get(modelLabel);
	return rates ? { modelLabel, ...rates } : null;
}

function ensureHumanHeader(ctx: RenderContext, timestamp?: string): void {
	if (ctx.lastSender !== "human") {
		renderTurnRuntime(ctx);
		const formattedTimestamp = timestamp ? formatTimestamp(timestamp) : "";
		const timestampStr = formattedTimestamp ? ` — ${formattedTimestamp}` : "";
		ctx.markdown.push(`# Human${timestampStr}`);
		ctx.lastSender = "human";
	}
}

function formatTimestamp(timestamp: string): string {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";

	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function noteAssistantTimestamp(
	ctx: RenderContext,
	timestamp: string | undefined,
): void {
	if (timestamp) {
		ctx.lastAssistantTimestamp = timestamp;
	}
}

function renderTurnRuntime(ctx: RenderContext): void {
	const runtimeStr = formatRuntime(
		ctx.lastUserTimestamp,
		ctx.lastAssistantTimestamp,
	);
	if (runtimeStr) {
		ctx.markdown.push(`*Agent runtime${runtimeStr}*`);
	}
	ctx.lastAssistantTimestamp = null;
}

function formatRuntime(
	userTimestamp: string | null,
	assistantTimestamp: string | null | undefined,
): string {
	if (!userTimestamp || !assistantTimestamp) return "";
	const start = new Date(userTimestamp).getTime();
	const end = new Date(assistantTimestamp).getTime();
	if (Number.isNaN(start) || Number.isNaN(end)) return "";
	const durationMs = end - start;
	if (durationMs < 0) return "";
	if (durationMs < 1000) return "";
	const seconds = Math.floor(durationMs / 1000);
	if (seconds < 60) return ` — ${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const remainingSeconds = seconds % 60;
	if (minutes < 60) return ` — ${minutes}m ${remainingSeconds}s`;
	const hours = Math.floor(minutes / 60);
	const remainingMinutes = minutes % 60;
	return ` — ${hours}h ${remainingMinutes}m`;
}

function ensureAssistantHeader(ctx: RenderContext): void {
	const model = ctx.currentModel;
	if (ctx.lastSender !== "assistant" || (model && model !== ctx.lastModel)) {
		const modelSuffix = model ? ` (${model})` : "";
		ctx.markdown.push(`# Codex CLI${modelSuffix}`);
		ctx.lastSender = "assistant";
		if (model) {
			ctx.lastModel = model;
		}
	}
}

function extractMessageText(payload: MessagePayload): string {
	const { content } = payload;
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) return "";

	const parts = content.map(formatMessageContentItem).filter(Boolean);

	return parts.join("\n\n");
}

function formatMessageContentItem(item: MessageContent): string {
	if ("text" in item) {
		return String(item.text);
	}

	return formatInputImagePlaceholder(item.image_url);
}

function formatInputImagePlaceholder(imageUrl: string): string {
	const mediaType = getDataUrlMediaType(imageUrl);
	return mediaType ? `[Attached image (${mediaType})]` : "[Attached image]";
}

function getDataUrlMediaType(value: string): string | null {
	const match = /^data:([^;,]+)[;,]/.exec(value);
	if (!match) return null;

	const mediaType = match[1];
	if (!mediaType) return null;
	const subtype = mediaType.split("/")[1];
	return subtype ?? mediaType;
}

function cleanUserContent(content: string): string {
	let cleaned = content;
	const patterns = [
		/<system_instruction>[\s\S]*?<\/system_instruction>/g,
		/<system-instruction>[\s\S]*?<\/system-instruction>/g,
		/<system-reminder>[\s\S]*?<\/system-reminder>/g,
		/<permissions instructions>[\s\S]*?<\/permissions instructions>/g,
		/<environment_context>[\s\S]*?<\/environment_context>/g,
		/<environment-context>[\s\S]*?<\/environment-context>/g,
		/<user_instructions>[\s\S]*?<\/user_instructions>/g,
		/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g,
		/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/g,
		/^# AGENTS\.md instructions for [^\n]*$/gm,
		/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/g,
	];

	for (const pattern of patterns) {
		cleaned = cleaned.replace(pattern, "");
	}

	return cleaned.trim();
}

function formatShellArguments(
	name: string,
	rawArgs: string,
): { command: string; metadata?: string } | null {
	if (!["exec_command", "shell_command"].includes(name)) return null;
	try {
		const value: unknown = JSON.parse(rawArgs);
		if (!value || typeof value !== "object" || Array.isArray(value))
			return null;
		const args = value as Record<string, unknown>;
		const key = name === "exec_command" ? "cmd" : "command";
		const command = args[key];
		if (typeof command !== "string") return null;
		const { [key]: _, ...rest } = args;
		const metadata = Object.keys(rest).length
			? JSON.stringify(rest, null, 2)
			: undefined;
		return metadata ? { command, metadata } : { command };
	} catch {
		return null;
	}
}

function formatArguments(
	rawArgs: string,
	javascript = false,
): { text: string; language?: string } | null {
	const trimmed = rawArgs.trim();
	if (!trimmed) return null;

	if (javascript) return { text: trimmed, language: "javascript" };
	const jsonFormatted = formatJsonString(trimmed);
	if (jsonFormatted) return jsonFormatted;

	const language = guessLanguage(trimmed);
	return { text: trimmed, language };
}

function formatOutput(
	rawOutput: string,
): { text: string; language?: string } | null {
	const trimmed = rawOutput.trim();
	if (!trimmed) return null;

	const jsonFormatted = formatJsonString(trimmed);
	const language = jsonFormatted?.language ?? guessLanguage(trimmed);
	const text = jsonFormatted?.text ?? trimmed;

	const lines = text.split(/\r?\n/);
	if (lines.length > MAX_OUTPUT_LINES) {
		const preview = lines.slice(0, PREVIEW_OUTPUT_LINES).join("\n");
		const remaining = lines.length - PREVIEW_OUTPUT_LINES;
		return {
			text: `${preview}\n... ${remaining} more lines`,
			language,
		};
	}

	return { text, language };
}

function formatJsonString(
	value: string,
): { text: string; language: string } | null {
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
		return null;
	}
	try {
		const parsed = JSON.parse(trimmed);
		return { text: JSON.stringify(parsed, null, 2), language: "json" };
	} catch {
		return null;
	}
}

function formatJsonLike(value: unknown): { text: string; language: string } {
	try {
		return { text: JSON.stringify(value, null, 2), language: "json" };
	} catch {
		return { text: String(value), language: "text" };
	}
}

function guessLanguage(value: string): string {
	if (value.startsWith("*** Begin Patch")) return "diff";
	if (value.startsWith("{") || value.startsWith("[")) return "json";
	return "text";
}
