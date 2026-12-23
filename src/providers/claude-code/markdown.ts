import { homedir, userInfo } from "node:os";
import { markdownAnchor } from "../../common/forks";
import { formatCodeBlock, formatToolInput } from "../../common/markdown";
import type { ProtectText } from "../../common/secrets";
import type {
	AssistantLine,
	AttachmentLine,
	FallbackContent,
	FrameLinkLine,
	JsonlLine,
	PrLinkLine,
	SummaryLine,
	SystemLine,
	TextContent,
	ThinkingContent,
	ToolResultContent,
	ToolUseContent,
	Usage,
	UserLine,
} from "./models";
import {
	isAiTitleLine,
	isAssistantLine,
	isAttachmentLine,
	isCustomTitleLine,
	isFrameLinkLine,
	isPrLinkLine,
	isSummaryLine,
	isSystemLine,
	isUserLine,
} from "./models";

type Sender = "human" | "assistant" | null;

interface UsageStats {
	inputTokens: number;
	outputTokens: number;
	cacheCreationTokens: number;
	cacheReadTokens: number;
}

interface TokenRates {
	input: number;
	output: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	cacheRead: number;
}

interface PricingInfo extends TokenRates {
	modelLabel: string;
	fastInput?: number;
	fastOutput?: number;
	longContext?: TokenRates & { threshold: number };
}

interface RenderContext {
	protect?: ProtectText | undefined;
	skipToolOutputs?: boolean | undefined;
	markdown: string[];
	toolResults: Map<string, ToolResultContent>;
	lastSender: Sender;
	lastModel: string | null;
	lastUserTimestamp: string | null;
	lastAssistantTimestamp: string | null;
	usage: UsageStats;
	usageCost: number | null;
	usageModelLabels: string[];
	usageUnpricedModels: string[];
	includedSubagents: number;
	cwd: string | null;
	homeDir: string;
	username: string;
	seenLinkUrls: Set<string>;
	messageAnchors: ReadonlySet<string> | undefined;
	seenMessageAnchors: Set<string>;
	lastGoal: { condition: string; met: boolean } | null;
}

export interface RenderOptions {
	protect?: ProtectText | undefined;
	skipToolOutputs?: boolean | undefined;
	usageLineGroups?: JsonlLine[][];
	includeUsageSummary?: boolean;
	forkNotice?: string;
	messageAnchors?: ReadonlySet<string> | undefined;
}

export function renderFromLines(
	lines: JsonlLine[],
	options?: RenderOptions,
): string {
	const usage = collectUsage([lines, ...(options?.usageLineGroups ?? [])]);

	// Extract cwd from first user or assistant line that has it
	let cwd: string | null = null;
	for (const line of lines) {
		if ((isUserLine(line) || isAssistantLine(line)) && line.cwd) {
			cwd = line.cwd;
			break;
		}
	}

	const ctx: RenderContext = {
		protect: options?.protect,
		skipToolOutputs: options?.skipToolOutputs,
		markdown: [],
		toolResults: new Map(),
		lastSender: null,
		lastModel: null,
		lastUserTimestamp: null,
		lastAssistantTimestamp: null,
		usage: usage.stats,
		usageCost: usage.cost,
		usageModelLabels: usage.modelLabels,
		usageUnpricedModels: usage.unpricedModels,
		includedSubagents: options?.usageLineGroups?.length ?? 0,
		cwd,
		homeDir: homedir(),
		username: userInfo().username,
		seenLinkUrls: new Set(),
		messageAnchors: options?.messageAnchors,
		seenMessageAnchors: new Set(),
		lastGoal: null,
	};

	// First pass: collect all tool results from user messages
	for (const line of lines) {
		if (isUserLine(line)) {
			collectToolResults(ctx, line);
		}
	}

	// Hoist the session title to the top (prefer user-authored over AI-generated)
	renderTitle(ctx, lines);
	if (options?.forkNotice) ctx.markdown.push(options.forkNotice);

	// Second pass: render messages
	for (const line of lines) {
		if (isSystemLine(line)) {
			renderSystemLine(ctx, line);
		} else if (isAttachmentLine(line)) {
			renderAttachmentLine(ctx, line);
		} else if (isUserLine(line)) {
			renderUserLine(ctx, line);
		} else if (isAssistantLine(line)) {
			renderAssistantLine(ctx, line);
		} else if (isSummaryLine(line)) {
			renderSummaryLine(ctx, line);
		} else if (isPrLinkLine(line)) {
			renderPrLinkLine(ctx, line);
		} else if (isFrameLinkLine(line)) {
			renderFrameLinkLine(ctx, line);
		}
		// Other metadata/event types are skipped (queue-operation,
		// file-history-snapshot, progress, last-prompt, mode, started, result,
		// bridge-session). Titles are hoisted above before this pass.
	}

	// Emit runtime for the last agent turn
	renderTurnRuntime(ctx);

	// Add usage summary at the end
	if (options?.includeUsageSummary !== false) {
		renderUsageSummary(ctx);
	}

	return ctx.markdown.join("\n\n");
}

function collectToolResults(ctx: RenderContext, line: UserLine): void {
	const { content } = line.message;

	if (typeof content === "string") {
		return;
	}

	for (const item of content) {
		if (item.type === "tool_result") {
			ctx.toolResults.set(item.tool_use_id, item);
		}
	}
}

function userText(line: UserLine): string {
	const { content } = line.message;
	if (typeof content === "string") return cleanUserContent(content);
	if (!Array.isArray(content)) return "";
	const text = content
		.filter((item) => item.type === "text")
		.map((item) => item.text)
		.join("\n\n");
	return cleanUserContent(text);
}

function renderUserLine(ctx: RenderContext, line: UserLine): void {
	const cleanContent = userText(line);
	if (cleanContent.trim()) {
		if (ctx.lastSender !== "human") {
			// Emit runtime for the previous agent turn before starting a new human turn
			renderTurnRuntime(ctx);
			const timestampStr = line.timestamp
				? ` — ${formatTimestamp(line.timestamp)}`
				: "";
			ctx.markdown.push(`# Human${timestampStr}`);
			ctx.lastSender = "human";
		}
		if (line.timestamp) {
			ctx.lastUserTimestamp = line.timestamp;
		}
		renderMessageAnchor(ctx, line);
		ctx.markdown.push(
			ctx.protect?.(cleanContent, "human message") ?? cleanContent,
		);
	}
}

function messageAnchor(line: UserLine | AssistantLine): string | undefined {
	const { uuid } = line;
	return typeof uuid === "string" && /^[\w-]+$/.test(uuid)
		? `message-${uuid}`
		: undefined;
}

export function visibleMessageAnchor(
	line: UserLine | AssistantLine,
): string | undefined {
	const visible = isUserLine(line)
		? Boolean(userText(line))
		: line.message.content.some((item) => {
				switch (item.type) {
					case "text":
						return Boolean(item.text.trim());
					case "tool_use":
						return true;
					case "thinking":
						return Boolean(item.thinking.trim());
					case "fallback":
						return Boolean(item.from?.model || item.to?.model);
					default:
						return false;
				}
			});
	return visible ? messageAnchor(line) : undefined;
}

function renderMessageAnchor(
	ctx: RenderContext,
	line: UserLine | AssistantLine,
): void {
	if (!ctx.messageAnchors?.size) return;
	const anchor = messageAnchor(line);
	if (
		!anchor ||
		!ctx.messageAnchors.has(anchor) ||
		ctx.seenMessageAnchors.has(anchor)
	)
		return;
	ctx.seenMessageAnchors.add(anchor);
	ctx.markdown.push(markdownAnchor(anchor));
}

function cleanUserContent(content: string): string {
	// Remove system instructions wrapped in XML tags
	let cleaned = content;

	// Remove <system_instruction>...</system_instruction>
	cleaned = cleaned.replace(
		/<system_instruction>[\s\S]*?<\/system_instruction>/g,
		"",
	);

	// Remove <system-instruction>...</system-instruction>
	cleaned = cleaned.replace(
		/<system-instruction>[\s\S]*?<\/system-instruction>/g,
		"",
	);

	// Remove <system-reminder>...</system-reminder>
	cleaned = cleaned.replace(
		/<system-reminder>[\s\S]*?<\/system-reminder>/g,
		"",
	);

	return cleaned.trim();
}

function renderAssistantLine(ctx: RenderContext, line: AssistantLine): void {
	const { content, model } = line.message;
	const parts: string[] = [];

	for (const item of content) {
		switch (item.type) {
			case "text":
				renderTextContent(parts, item);
				break;
			case "tool_use":
				renderToolUseContent(ctx, parts, item);
				break;
			case "thinking":
				renderThinkingContent(parts, item);
				break;
			case "fallback":
				renderFallbackContent(parts, item);
				break;
		}
	}

	// Track the last assistant timestamp for runtime calculation
	if (line.timestamp) {
		ctx.lastAssistantTimestamp = line.timestamp;
	}

	if (parts.length > 0) {
		// Show header if sender changed or model changed
		if (ctx.lastSender !== "assistant" || (model && model !== ctx.lastModel)) {
			const modelSuffix = model ? ` (${formatModelName(model)})` : "";
			ctx.markdown.push(`# Claude Code${modelSuffix}`);
			ctx.lastSender = "assistant";
			if (model) ctx.lastModel = model;
		}
		renderMessageAnchor(ctx, line);
		ctx.markdown.push(...parts);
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
	// Reset so we don't double-emit
	ctx.lastAssistantTimestamp = null;
}

function renderTitle(ctx: RenderContext, lines: JsonlLine[]): void {
	let aiTitle: string | undefined;
	let customTitle: string | undefined;

	for (const line of lines) {
		if (isCustomTitleLine(line) && line.customTitle?.trim()) {
			customTitle = line.customTitle.trim();
		} else if (isAiTitleLine(line) && line.aiTitle?.trim()) {
			aiTitle = line.aiTitle.trim();
		}
	}

	const title = customTitle ?? aiTitle;
	if (title) {
		ctx.markdown.push(`# ${title}`);
	}
}

function renderPrLinkLine(ctx: RenderContext, line: PrLinkLine): void {
	const url = line.prUrl?.trim();
	if (!url || ctx.seenLinkUrls.has(url)) return;
	ctx.seenLinkUrls.add(url);

	const label =
		line.prRepository && line.prNumber
			? `${line.prRepository}#${line.prNumber}`
			: line.prNumber
				? `#${line.prNumber}`
				: url;
	pushEventBlock(ctx, `> **PR created:** [${label}](${url})`);
}

function renderFrameLinkLine(ctx: RenderContext, line: FrameLinkLine): void {
	const url = line.frameUrl?.trim();
	if (!url || ctx.seenLinkUrls.has(url)) return;
	ctx.seenLinkUrls.add(url);

	const path = line.path?.trim();
	const name = path ? (path.split("/").pop() ?? path) : "artifact";
	pushEventBlock(ctx, `> **Artifact:** [${name}](${url})`);
}

function renderSummaryLine(ctx: RenderContext, line: SummaryLine): void {
	// Render conversation summaries as a blockquote
	if (line.summary?.trim()) {
		ctx.markdown.push(`> **Summary:** ${line.summary}`);
		ctx.lastSender = null; // Reset sender after summary
	}
}

function renderSystemLine(ctx: RenderContext, line: SystemLine): void {
	switch (line.subtype) {
		case "bridge_status": {
			const content = line.content?.trim();
			const url =
				line.url && content?.includes(line.url) ? undefined : line.url;
			const parts = [content, url].filter(
				(part, index, array): part is string =>
					Boolean(part) && array.indexOf(part) === index,
			);
			if (parts.length > 0) {
				pushEventBlock(ctx, `> **Remote control:** ${parts.join(" ")}`);
			}
			return;
		}
		case "away_summary": {
			const content = line.content
				?.replace(/\s*\(disable recaps in \/config\)\s*$/, "")
				.trim();
			if (content) {
				pushEventBlock(ctx, `> **Away summary:** ${content}`);
			}
			return;
		}
		case "informational": {
			if (line.content?.trim()) {
				pushEventBlock(ctx, `> **Info:** ${line.content.trim()}`);
			}
			return;
		}
		case "stop_hook_summary": {
			const hookErrorCount = line.hookErrors?.length ?? 0;
			const notes: string[] = [];
			if (line.hookCount && line.hookCount > 0) {
				notes.push(
					`${line.hookCount} hook${line.hookCount === 1 ? "" : "s"} ran`,
				);
			}
			if (hookErrorCount > 0) {
				notes.push(`${hookErrorCount} error${hookErrorCount === 1 ? "" : "s"}`);
			}
			if (line.preventedContinuation) {
				notes.push("continuation prevented");
			}
			if (line.hasOutput) {
				notes.push("hook output available");
			}
			if (hookErrorCount > 0 || line.preventedContinuation || line.hasOutput) {
				pushEventBlock(ctx, `> **Stop hooks:** ${notes.join(", ")}`);
			}
			return;
		}
		case "compact_boundary": {
			const content = line.content?.trim() || "Conversation compacted";
			pushEventBlock(ctx, `> **${content}**`);
			return;
		}
		case "subagent_file_changes": {
			const created = line.bashEditDiff?.createdFiles ?? [];
			const deleted = line.bashEditDiff?.deletedFiles ?? [];
			// Created and deleted files are also listed as changed.
			const other = new Set([...created, ...deleted]);
			const modified = (line.bashEditDiff?.changedFiles ?? []).filter(
				(path) => !other.has(path),
			);
			const parts = Object.entries({ created, modified, deleted })
				.filter(([, paths]) => paths.length > 0)
				.map(
					([label, paths]) =>
						`${paths.length} ${label}${formatNamePreview(paths.map((path) => maskPath(ctx, path)))}`,
				);
			if (parts.length > 0) {
				pushEventBlock(ctx, `> **Subagent file changes:** ${parts.join("; ")}`);
			}
			return;
		}
		case "turn_duration":
			return;
		default: {
			if (line.content?.trim()) {
				const label = line.subtype ? `System (${line.subtype})` : "System";
				pushEventBlock(ctx, `> **${label}:** ${line.content.trim()}`);
			}
		}
	}
}

function renderAttachmentLine(ctx: RenderContext, line: AttachmentLine): void {
	const attachment = line.attachment;
	if (!attachment) {
		return;
	}

	switch (attachment.type) {
		case "deferred_tools_delta": {
			const summary = formatDeltaSummary(
				"tools",
				attachment.addedNames,
				attachment.removedNames,
			);
			if (summary) {
				pushEventBlock(ctx, `> **Tool availability updated:** ${summary}`);
			}
			return;
		}
		case "deferred_tools_record": {
			const count = attachment.entries?.length ?? 0;
			if (count > 0) {
				pushEventBlock(ctx, `> **Deferred tools listed:** ${count} available`);
			}
			return;
		}
		case "mcp_instructions_delta": {
			const summary = formatDeltaSummary(
				"instructions",
				attachment.addedNames,
				attachment.removedNames,
			);
			if (summary) {
				pushEventBlock(ctx, `> **MCP instructions updated:** ${summary}`);
			}
			return;
		}
		case "skill_listing": {
			const count = attachment.skillCount;
			if (typeof count === "number" && count > 0) {
				const prefix = attachment.isInitial
					? "Initial skills loaded"
					: "Skills updated";
				pushEventBlock(ctx, `> **${prefix}:** ${count} available`);
			}
			return;
		}
		case "task_reminder": {
			const itemCount = attachment.itemCount ?? 0;
			const hasContent =
				typeof attachment.content === "string"
					? attachment.content.trim().length > 0
					: Array.isArray(attachment.content) && attachment.content.length > 0;
			if (itemCount > 0 || hasContent) {
				pushEventBlock(
					ctx,
					`> **Task reminder:** ${itemCount || "pending"} item(s)`,
				);
			}
			return;
		}
		case "task_status": {
			const status = attachment.status?.trim();
			if (!status) {
				return;
			}
			const kind = attachment.taskType ?? attachment.shell?.kind ?? "task";
			const description = attachment.description?.trim();
			pushEventBlock(
				ctx,
				`> **Background task (${kind}):** ${status}${description ? ` — ${description}` : ""}`,
			);
			return;
		}
		case "async_hook_response": {
			if (
				!isMeaningfulHookResponse(
					attachment.stdout,
					attachment.stderr,
					attachment.exitCode,
				)
			) {
				return;
			}
			const hookLabel = [attachment.hookName, attachment.hookEvent]
				.filter(Boolean)
				.join(" / ");
			const summary = [`exit ${attachment.exitCode ?? 0}`];
			if (attachment.stderr?.trim()) {
				summary.push("stderr");
			}
			if (attachment.stdout?.trim()) {
				summary.push("stdout");
			}
			const blocks = [
				`> **Hook response${hookLabel ? ` (${hookLabel})` : ""}:** ${summary.join(", ")}`,
			];
			const output = formatAttachmentOutputBlock(
				attachment.stdout,
				attachment.stderr,
			);
			if (output) {
				blocks.push(output);
			}
			pushEventBlock(ctx, ...blocks);
			return;
		}
		case "edited_text_file": {
			if (
				!attachment.filename ||
				shouldSkipEditedTextFile(attachment.filename)
			) {
				return;
			}
			const blocks = [
				`> **Edited text file:** \`${maskPath(ctx, attachment.filename)}\``,
			];
			if (attachment.snippet?.trim()) {
				blocks.push(
					[
						"<details><summary>Snippet</summary>",
						"",
						formatCodeBlock(attachment.snippet.trim().slice(0, 1200), "text"),
						"",
						"</details>",
					].join("\n"),
				);
			}
			pushEventBlock(ctx, ...blocks);
			return;
		}
		case "invoked_skills": {
			const names = (attachment.skills ?? [])
				.map((skill) => skill.name?.trim())
				.filter((name): name is string => Boolean(name));
			if (names.length > 0) {
				pushEventBlock(
					ctx,
					`> **Skill invoked:** ${names.map((name) => `\`${name}\``).join(", ")}`,
				);
			}
			return;
		}
		case "dynamic_skill": {
			const names = (attachment.skillNames ?? []).filter(Boolean);
			if (names.length > 0) {
				const source = attachment.displayPath
					? ` (from \`${maskPath(ctx, attachment.displayPath)}\`)`
					: "";
				pushEventBlock(
					ctx,
					`> **Dynamic skills loaded:** ${names.map((name) => `\`${name}\``).join(", ")}${source}`,
				);
			}
			return;
		}
		case "pdf_reference": {
			if (!attachment.filename) {
				return;
			}
			const details: string[] = [];
			if (attachment.pageCount) {
				details.push(
					`${attachment.pageCount} page${attachment.pageCount === 1 ? "" : "s"}`,
				);
			}
			const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
			pushEventBlock(
				ctx,
				`> **PDF:** \`${maskPath(ctx, attachment.filename)}\`${suffix}`,
			);
			return;
		}
		case "diagnostics": {
			const lines = (attachment.files ?? [])
				.map((file) => formatDiagnosticsFile(ctx, file))
				.filter((line): line is string => Boolean(line));
			if (lines.length > 0) {
				pushEventBlock(
					ctx,
					["> **Diagnostics:**", ...lines.map((line) => `> - ${line}`)].join(
						"\n",
					),
				);
			}
			return;
		}
		case "structured_output": {
			if (attachment.data === undefined || attachment.data === null) {
				return;
			}
			const json = JSON.stringify(attachment.data, null, 2);
			pushEventBlock(
				ctx,
				[
					"> **Structured output:**",
					"<details><summary>Data</summary>",
					"",
					formatCodeBlock(json.slice(0, 3000), "json"),
					"",
					"</details>",
				].join("\n"),
			);
			return;
		}
		case "hook_blocking_error": {
			const label = attachment.hookName || attachment.hookEvent;
			const blocks = [`> **Hook blocked${label ? ` (${label})` : ""}**`];
			const error = attachment.blockingError?.blockingError?.trim();
			if (error && !ctx.skipToolOutputs) {
				const output = formatCodeBlock(error, "text");
				blocks.push(ctx.protect?.(output, "tool output", error) ?? output);
			}
			pushEventBlock(ctx, ...blocks);
			return;
		}
		case "hook_cancelled": {
			const label = attachment.hookName || attachment.hookEvent;
			const reason = attachment.timedOut
				? `timed out${attachment.timeoutMs ? ` after ${attachment.timeoutMs}ms` : ""}`
				: "cancelled";
			pushEventBlock(
				ctx,
				`> **Hook cancelled${label ? ` (${label})` : ""}:** ${reason}`,
			);
			return;
		}
		case "agent_ask_notice": {
			const text = attachment.lines?.join("\n").trim();
			if (text) {
				pushEventBlock(ctx, formatQuote("Agent permission", text));
			}
			return;
		}
		case "goal_status": {
			// The goal is rechecked after every turn; only transitions matter.
			const { condition, met, reason } = attachment;
			if (ctx.lastGoal?.condition === condition && ctx.lastGoal.met === met) {
				return;
			}
			ctx.lastGoal = { condition, met };
			const text = met && reason?.trim() ? reason : condition;
			const block = formatQuote(met ? "Goal met" : "Goal set", text.trim());
			pushEventBlock(ctx, ctx.protect?.(block, "human message", text) ?? block);
			return;
		}
		case "date_change": {
			if (attachment.newDate?.trim()) {
				pushEventBlock(ctx, `> **Date changed:** ${attachment.newDate}`);
			}
			return;
		}
		default: {
			if (typeof attachment.content === "string" && attachment.content.trim()) {
				pushEventBlock(
					ctx,
					`> **Attachment (${attachment.type}):** ${attachment.content.trim()}`,
				);
			}
		}
	}
}

function pushEventBlock(ctx: RenderContext, ...blocks: string[]): void {
	if (blocks.length === 0) {
		return;
	}

	if (ctx.lastSender === "assistant" && ctx.lastAssistantTimestamp) {
		renderTurnRuntime(ctx);
	}

	ctx.markdown.push(...blocks);
	ctx.lastSender = null;
}

function formatQuote(label: string, text: string): string {
	return `> **${label}:** ${text.replaceAll("\n", "\n> ")}`;
}

function formatDiagnosticsFile(
	ctx: RenderContext,
	file: {
		uri?: string | undefined;
		diagnostics?:
			| { message?: string | undefined; severity?: string | undefined }[]
			| undefined;
	},
): string | null {
	const diagnostics = file.diagnostics ?? [];
	if (diagnostics.length === 0) {
		return null;
	}

	const counts = new Map<string, number>();
	for (const diagnostic of diagnostics) {
		const severity = diagnostic.severity?.toLowerCase() || "issue";
		counts.set(severity, (counts.get(severity) ?? 0) + 1);
	}

	const summary = [...counts.entries()]
		.map(([severity, count]) => `${count} ${severity}${count === 1 ? "" : "s"}`)
		.join(", ");

	const path = file.uri ? maskPath(ctx, file.uri) : "unknown file";
	return `\`${path}\` — ${summary}`;
}

function formatDeltaSummary(
	label: string,
	addedNames?: string[],
	removedNames?: string[],
): string {
	const parts: string[] = [];
	const addedCount = addedNames?.length ?? 0;
	const removedCount = removedNames?.length ?? 0;

	if (addedCount > 0) {
		parts.push(`+${addedCount} ${label}${formatNamePreview(addedNames ?? [])}`);
	}
	if (removedCount > 0) {
		parts.push(
			`-${removedCount} ${label}${formatNamePreview(removedNames ?? [])}`,
		);
	}

	return parts.join("; ");
}

function formatNamePreview(names: string[], max = 5): string {
	if (names.length === 0) {
		return "";
	}

	const preview = names
		.slice(0, max)
		.map((name) => `\`${name}\``)
		.join(", ");
	if (names.length <= max) {
		return ` (${preview})`;
	}

	return ` (${preview}, ... +${names.length - max} more)`;
}

function isMeaningfulHookResponse(
	stdout?: string,
	stderr?: string,
	exitCode?: number,
): boolean {
	if ((exitCode ?? 0) !== 0) {
		return true;
	}
	if (stderr?.trim()) {
		return true;
	}
	if (!stdout?.trim()) {
		return false;
	}

	return !/^Output truncated \(0KB total\)\./.test(stdout.trim());
}

function formatAttachmentOutputBlock(
	stdout?: string,
	stderr?: string,
): string | null {
	const sections: string[] = [];

	if (stdout?.trim()) {
		sections.push("**stdout**");
		sections.push(formatCodeBlock(stdout.trim().slice(0, 2000), "text"));
	}

	if (stderr?.trim()) {
		sections.push("**stderr**");
		sections.push(formatCodeBlock(stderr.trim().slice(0, 2000), "text"));
	}

	if (sections.length === 0) {
		return null;
	}

	return sections.join("\n");
}

function shouldSkipEditedTextFile(filename: string): boolean {
	return filename.startsWith("/tmp/") || filename.startsWith("/private/tmp/");
}

interface UsageAggregation {
	stats: UsageStats;
	cost: number | null;
	modelLabels: string[];
	unpricedModels: string[];
}

function collectUsage(lineGroups: JsonlLine[][]): UsageAggregation {
	const stats: UsageStats = {
		inputTokens: 0,
		outputTokens: 0,
		cacheCreationTokens: 0,
		cacheReadTokens: 0,
	};
	const modelLabels = new Set<string>();
	const unpricedModels = new Set<string>();
	let cost = 0;

	// Bill each assistant message exactly once, keyed on message.id.
	//
	// Dedup is GLOBAL across all lineGroups (the main transcript plus every
	// sub-agent transcript), not per-file. message.id uniquely identifies a
	// billed API response, so this guarantees we never over-count when the same
	// response appears in more than one transcript — e.g. a sub-agent invoked
	// several times (each invocation is a distinct file with distinct ids, so
	// each is correctly billed separately), or the rarer case of one response
	// being written into two files (collapsed to one here). Keep per-file dedup
	// out of this: it would miss cross-file duplicates.
	//
	// A streamed assistant message is also written multiple times under one
	// message.id: early partials (stop_reason null, small output_tokens) then a
	// final complete row. Keep the most complete row — the greatest
	// output_tokens (output grows monotonically while streaming; input/cache are
	// fixed at request start). Rows without a message.id can't be deduped, so
	// keep each.
	type UsageEntry = { usage: Usage; model: string | null };
	const bestById = new Map<string, UsageEntry>();
	const anonymous: UsageEntry[] = [];

	for (const lines of lineGroups) {
		for (const line of lines) {
			if (!isAssistantLine(line) || !line.message.usage) continue;
			const entry: UsageEntry = {
				usage: line.message.usage,
				model: line.message.model ?? null,
			};
			const messageId = line.message.id;
			if (!messageId) {
				anonymous.push(entry);
				continue;
			}
			const existing = bestById.get(messageId);
			if (
				!existing ||
				(entry.usage.output_tokens ?? 0) > (existing.usage.output_tokens ?? 0)
			) {
				bestById.set(messageId, entry);
			}
		}
	}

	let hasPricedUsage = false;
	for (const { usage, model } of [...bestById.values(), ...anonymous]) {
		accumulateUsage(stats, usage);
		if (!hasBillableUsage(usage)) continue;
		const pricing = getPricing(model);
		if (pricing) {
			hasPricedUsage = true;
			modelLabels.add(pricing.modelLabel);
			cost += calculateUsageCost(usage, pricing);
		} else {
			unpricedModels.add(model ?? "unknown model");
		}
	}

	return {
		stats,
		cost: hasPricedUsage ? cost : null,
		modelLabels: [...modelLabels],
		unpricedModels: [...unpricedModels],
	};
}

function hasBillableUsage(usage: Usage): boolean {
	return (
		(usage.input_tokens ?? 0) > 0 ||
		(usage.output_tokens ?? 0) > 0 ||
		(usage.cache_creation_input_tokens ?? 0) > 0 ||
		(usage.cache_read_input_tokens ?? 0) > 0
	);
}

function accumulateUsage(target: UsageStats, usage: Usage): void {
	target.inputTokens += usage.input_tokens ?? 0;
	target.outputTokens += usage.output_tokens ?? 0;
	target.cacheCreationTokens += usage.cache_creation_input_tokens ?? 0;
	target.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
}

function calculateUsageCost(usage: Usage, pricing: PricingInfo): number {
	const input = usage.input_tokens ?? 0;
	const cacheRead = usage.cache_read_input_tokens ?? 0;
	const cacheWrite5m = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0;
	const cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
	const unclassifiedCacheWrite = Math.max(
		(usage.cache_creation_input_tokens ?? 0) - cacheWrite5m - cacheWrite1h,
		0,
	);
	const promptTokens =
		input + cacheRead + cacheWrite5m + cacheWrite1h + unclassifiedCacheWrite;
	const rates =
		pricing.longContext && promptTokens > pricing.longContext.threshold
			? pricing.longContext
			: pricing;
	const isFast =
		usage.speed === "fast" &&
		pricing.fastInput !== undefined &&
		pricing.fastOutput !== undefined;
	const inputRate = isFast ? (pricing.fastInput ?? rates.input) : rates.input;
	const outputRate = isFast
		? (pricing.fastOutput ?? rates.output)
		: rates.output;
	// Cache multipliers stack on top of the fast rate; derive them from the
	// model's standard ratios since some models (e.g. Opus 5.5 at 0.05x) don't
	// use the usual 0.1x cache-read multiplier.
	const cacheWrite5mRate = isFast
		? inputRate * (rates.cacheWrite5m / rates.input)
		: rates.cacheWrite5m;
	const cacheWrite1hRate = isFast
		? inputRate * (rates.cacheWrite1h / rates.input)
		: rates.cacheWrite1h;
	const cacheReadRate = isFast
		? inputRate * (rates.cacheRead / rates.input)
		: rates.cacheRead;
	const geographyMultiplier = usage.inference_geo === "us" ? 1.1 : 1;

	return (
		((input * inputRate +
			(usage.output_tokens ?? 0) * outputRate +
			(cacheWrite5m + unclassifiedCacheWrite) * cacheWrite5mRate +
			cacheWrite1h * cacheWrite1hRate +
			cacheRead * cacheReadRate) *
			geographyMultiplier) /
		1_000_000
	);
}

// Pricing per million tokens.
// Source: https://platform.claude.com/docs/en/about-claude/pricing
const PRICING = {
	fableAndMythos5: {
		modelLabel: "claude-fable/mythos-5",
		input: 10,
		output: 50,
		cacheWrite5m: 12.5,
		cacheWrite1h: 20,
		cacheRead: 1,
	},
	// 5.1 uses a lower cache-hit multiplier (0.025x input vs the standard 0.1x
	// everyone else uses) — added 2026-09-05, verified against live Anthropic docs.
	fableAndMythos51: {
		modelLabel: "claude-fable/mythos-5.1",
		input: 10,
		output: 50,
		cacheWrite5m: 12.5,
		cacheWrite1h: 20,
		cacheRead: 0.25,
	},
	fableAndMythos52: {
		modelLabel: "claude-fable/mythos-5.2",
		input: 8,
		output: 40,
		cacheWrite5m: 10,
		cacheWrite1h: 16,
		cacheRead: 0.2,
		fastInput: 16,
		fastOutput: 80,
	},
	haiku55: {
		modelLabel: "claude-haiku-5.5",
		input: 0.1,
		output: 0.5,
		cacheWrite5m: 0.125,
		cacheWrite1h: 0.2,
		cacheRead: 0.01,
		longContext: {
			threshold: 100_000,
			input: 0.5,
			output: 2.5,
			cacheWrite5m: 0.625,
			cacheWrite1h: 1,
			cacheRead: 0.05,
		},
	},
	haiku45: {
		modelLabel: "claude-haiku-4.5",
		input: 1,
		output: 5,
		cacheWrite5m: 1.25,
		cacheWrite1h: 2,
		cacheRead: 0.1,
	},
	haiku35: {
		modelLabel: "claude-haiku-3.5",
		input: 0.8,
		output: 4,
		cacheWrite5m: 1,
		cacheWrite1h: 1.6,
		cacheRead: 0.08,
	},
	// Sonnet 5's $2/$10 introductory price became permanent (the scheduled
	// 2026-09-01 increase to $3/$15 was cancelled) — added 2026-08-16, verified
	// against live Anthropic docs.
	sonnet5: {
		modelLabel: "claude-sonnet-5",
		input: 2,
		output: 10,
		cacheWrite5m: 2.5,
		cacheWrite1h: 4,
		cacheRead: 0.2,
	},
	// Added 2026-10-02 from the official Claude Sonnet 5.5 model page. The
	// cache-hit multiplier is 0.05x, half of Sonnet 5's.
	sonnet55: {
		modelLabel: "claude-sonnet-5.5",
		input: 2,
		output: 10,
		cacheWrite5m: 2.5,
		cacheWrite1h: 4,
		cacheRead: 0.1,
	},
	sonnet4Through46: {
		modelLabel: "claude-sonnet-4/4.5/4.6",
		input: 3,
		output: 15,
		cacheWrite5m: 3.75,
		cacheWrite1h: 6,
		cacheRead: 0.3,
	},
	// Added 2026-08-16: previously fell through to opus45Plus, which has the
	// same standard rate but no fast-mode fields, so fast-mode Opus 5 usage
	// was silently billed at the standard rate instead of the $10/$50 premium.
	// Opus 5.5 is cheaper than Opus 5 and uses a 0.05x cache-hit multiplier —
	// added 2026-09-24, verified against live Anthropic docs.
	opus55: {
		modelLabel: "claude-opus-5.5",
		input: 4,
		output: 20,
		cacheWrite5m: 5,
		cacheWrite1h: 8,
		cacheRead: 0.2,
		fastInput: 8,
		fastOutput: 40,
	},
	opus5: {
		modelLabel: "claude-opus-5",
		input: 5,
		output: 25,
		cacheWrite5m: 6.25,
		cacheWrite1h: 10,
		cacheRead: 0.5,
		fastInput: 10,
		fastOutput: 50,
	},
	opus45Plus: {
		modelLabel: "claude-opus-4.5/4.6",
		input: 5,
		output: 25,
		cacheWrite5m: 6.25,
		cacheWrite1h: 10,
		cacheRead: 0.5,
	},
	// Fast mode is not available on Opus 4.7 (requests with speed: "fast"
	// error out) — removed the stale $30/$150 fast rate 2026-09-05, verified
	// against live Anthropic docs.
	opus47: {
		modelLabel: "claude-opus-4.7",
		input: 5,
		output: 25,
		cacheWrite5m: 6.25,
		cacheWrite1h: 10,
		cacheRead: 0.5,
	},
	opus48: {
		modelLabel: "claude-opus-4.8",
		input: 5,
		output: 25,
		cacheWrite5m: 6.25,
		cacheWrite1h: 10,
		cacheRead: 0.5,
		fastInput: 10,
		fastOutput: 50,
	},
	opusLegacy: {
		modelLabel: "claude-opus-4/4.1",
		input: 15,
		output: 75,
		cacheWrite5m: 18.75,
		cacheWrite1h: 30,
		cacheRead: 1.5,
	},
} satisfies Record<string, PricingInfo>;

function renderUsageSummary(ctx: RenderContext): void {
	const { usage } = ctx;
	const totalInput =
		usage.inputTokens + usage.cacheCreationTokens + usage.cacheReadTokens;

	if (totalInput === 0 && usage.outputTokens === 0) {
		return; // No usage data
	}

	ctx.markdown.push("---");
	ctx.markdown.push("## Usage Summary");

	const lines = [
		`- **Input tokens:** ${formatNumber(usage.inputTokens)}`,
		`- **Output tokens:** ${formatNumber(usage.outputTokens)}`,
	];

	if (usage.cacheCreationTokens > 0 || usage.cacheReadTokens > 0) {
		lines.push(
			`- **Cache creation:** ${formatNumber(usage.cacheCreationTokens)}`,
		);
		lines.push(`- **Cache read:** ${formatNumber(usage.cacheReadTokens)}`);
	}
	if (ctx.includedSubagents > 0) {
		lines.push(
			`- **Included subagents:** ${formatNumber(ctx.includedSubagents)}`,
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
}

function getPricing(model: string | null): PricingInfo | null {
	if (!model) return null;
	const normalized = model.toLowerCase();
	if (/(?:fable|mythos)-5[.-]2\b/.test(normalized)) {
		return PRICING.fableAndMythos52;
	}
	if (
		normalized.includes("fable-5-1") ||
		normalized.includes("fable-5.1") ||
		normalized.includes("mythos-5-1") ||
		normalized.includes("mythos-5.1")
	) {
		return PRICING.fableAndMythos51;
	}
	if (normalized.includes("fable") || normalized.includes("mythos")) {
		return PRICING.fableAndMythos5;
	}
	if (
		normalized.endsWith("opus-4") ||
		normalized.includes("opus-4-0") ||
		normalized.includes("opus-4-1") ||
		normalized.includes("opus-4.1") ||
		normalized.includes("opus-4-202")
	) {
		return PRICING.opusLegacy;
	}
	if (normalized.includes("opus-4-8")) return PRICING.opus48;
	if (normalized.includes("opus-4-7")) return PRICING.opus47;
	if (normalized.includes("opus-5-5") || normalized.includes("opus-5.5")) {
		return PRICING.opus55;
	}
	if (normalized.includes("opus-5")) return PRICING.opus5;
	if (normalized.includes("opus")) return PRICING.opus45Plus;
	if (/haiku-5[.-]5\b/.test(normalized)) return PRICING.haiku55;
	if (normalized.includes("haiku-3-5") || normalized.includes("3-5-haiku")) {
		return PRICING.haiku35;
	}
	if (normalized.includes("haiku")) return PRICING.haiku45;
	if (normalized.includes("sonnet-5-5") || normalized.includes("sonnet-5.5")) {
		return PRICING.sonnet55;
	}
	if (normalized.includes("sonnet-5")) return PRICING.sonnet5;
	if (normalized.includes("sonnet")) return PRICING.sonnet4Through46;
	return null;
}

function formatNumber(n: number): string {
	return n.toLocaleString();
}

function formatTimestamp(timestamp: string): string {
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	// Format as "Mar 23, 2026 07:09"
	return date.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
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

function formatModelName(model: string): string {
	// Convert model ID to friendly name
	// e.g., "claude-sonnet-4-5-20250929" -> "Sonnet 4.5"
	if (model === "<synthetic>") return "Synthetic";
	if (model.includes("opus")) {
		const match = model.match(/opus-?(\d+)?-?(\d+)?/);
		if (match?.[1] && match?.[2]) {
			return `Opus ${match[1]}.${match[2]}`;
		}
		return "Opus";
	}
	if (model.includes("sonnet")) {
		const match = model.match(/sonnet-?(\d+)?-?(\d+)?/);
		if (match?.[1] && match?.[2]) {
			return `Sonnet ${match[1]}.${match[2]}`;
		}
		return "Sonnet";
	}
	if (model.includes("haiku")) {
		const match = model.match(/haiku-?(\d+)?-?(\d+)?/);
		if (match?.[1] && match?.[2]) {
			return `Haiku ${match[1]}.${match[2]}`;
		}
		return "Haiku";
	}
	return model;
}

function renderTextContent(parts: string[], content: TextContent): void {
	if (content.text.trim()) {
		parts.push(content.text);
	}
}

function renderThinkingContent(
	parts: string[],
	content: ThinkingContent,
): void {
	if (content.thinking.trim()) {
		parts.push("<details><summary>Thinking</summary>");
		parts.push(content.thinking.trim());
		parts.push("</details>");
	}
}

function renderFallbackContent(
	parts: string[],
	content: FallbackContent,
): void {
	const fromModel = content.from?.model;
	const toModel = content.to?.model;
	if (!fromModel && !toModel) return;

	const fromStr = fromModel ? formatModelName(fromModel) : "unknown";
	const toStr = toModel ? formatModelName(toModel) : "unknown";
	parts.push(`*Model fallback: ${fromStr} -> ${toStr}*`);
}

function renderToolUseContent(
	ctx: RenderContext,
	parts: string[],
	content: ToolUseContent,
): void {
	const { name, input, id } = content;

	switch (name) {
		case "Read": {
			const typedInput = input as { file_path?: string };
			parts.push(`## Read \`${formatToolPath(ctx, typedInput.file_path)}\``);
			break;
		}
		case "Write": {
			const typedInput = input as { file_path?: string; content?: string };
			const contentText = typedInput.content ?? "";
			const lineCount = contentText.split("\n").length;
			parts.push(`## Write \`${formatToolPath(ctx, typedInput.file_path)}\``);
			const ext = getFileExtension(typedInput.file_path);
			// Truncate long files
			if (lineCount > 50) {
				const preview = contentText.split("\n").slice(0, 30).join("\n");
				parts.push(
					formatCodeBlock(
						`${preview.trim()}\n// ... ${lineCount - 30} more lines`,
						ext,
					),
				);
			} else {
				parts.push(formatCodeBlock(contentText.trim(), ext));
			}
			break;
		}
		case "Edit": {
			const typedInput = input as {
				file_path?: string;
				old_string?: string;
				new_string?: string;
			};
			const oldString = typedInput.old_string ?? "";
			const newString = typedInput.new_string ?? "";
			parts.push(`## Edit \`${formatToolPath(ctx, typedInput.file_path)}\``);
			const oldLines = oldString.split("\n").length;
			const newLines = newString.split("\n").length;
			// For large edits, show a summary
			if (oldLines > 30 || newLines > 30) {
				parts.push(`*Replaced ${oldLines} lines with ${newLines} lines*`);
				// Show first few lines of the diff
				const oldPreview = oldString.split("\n").slice(0, 10).join("\n-");
				const newPreview = newString.split("\n").slice(0, 10).join("\n+");
				parts.push("<details><summary>Diff preview</summary>");
				parts.push(
					formatCodeBlock(
						`-${oldPreview.trimEnd()}\n...\n+${newPreview.trimEnd()}\n...`,
						"diff",
					),
				);
				parts.push("</details>");
			} else {
				const oldStr = oldString.replace(/\n/g, "\n-");
				const newStr = newString.replace(/\n/g, "\n+");
				parts.push(
					formatCodeBlock(`-${oldStr.trimEnd()}\n+${newStr.trimEnd()}`, "diff"),
				);
			}
			break;
		}
		case "Bash": {
			const typedInput = input as { command?: string; description?: string };
			const desc = typedInput.description ? `: ${typedInput.description}` : "";
			const command = typedInput.command ?? "";
			parts.push(`## Bash${desc}`);
			parts.push(formatToolInput(maskText(ctx, command.trim()), "bash"));
			renderToolResultIfExists(ctx, parts, id);
			break;
		}
		case "Glob":
		case "Grep": {
			const typedInput = input as { pattern: string; path?: string };
			const pathStr = typedInput.path
				? ` in \`${maskPath(ctx, typedInput.path)}\``
				: "";
			parts.push(`## ${name}: \`${typedInput.pattern}\`${pathStr}`);
			renderToolResultIfExists(ctx, parts, id);
			break;
		}
		case "TodoWrite": {
			const typedInput = input as {
				todos: Array<{ content: string; status: string }>;
			};
			parts.push("## Todos");
			const todoLines = typedInput.todos.map((todo) => {
				const checkbox =
					todo.status === "completed"
						? "[x]"
						: todo.status === "in_progress"
							? "[~]"
							: "[ ]";
				return `- ${checkbox} ${todo.content}`;
			});
			parts.push(todoLines.join("\n"));
			break;
		}
		case "Agent":
		case "Task": {
			const typedInput = input as {
				description?: string;
				prompt?: string;
				subagent_type?: string;
			};
			parts.push(`## Task: ${typedInput.description ?? "unknown"}`);
			if (typedInput.subagent_type) {
				parts.push(`Agent: ${typedInput.subagent_type}`);
			}
			if (typedInput.prompt) {
				parts.push(formatCodeBlock(maskText(ctx, typedInput.prompt.trim())));
			}
			// Render the sub-agent's final response only (not its full
			// transcript). Its token usage is still counted via usageLineGroups.
			renderToolResultIfExists(ctx, parts, id);
			break;
		}
		case "WebFetch": {
			const typedInput = input as { url?: string; prompt?: string };
			parts.push(`## WebFetch: ${typedInput.url ?? "unknown"}`);
			if (typedInput.prompt) {
				parts.push(`> ${typedInput.prompt.split("\n")[0]}`);
			}
			renderToolResultIfExists(ctx, parts, id);
			break;
		}
		case "WebSearch": {
			const typedInput = input as { query?: string };
			parts.push(`## WebSearch: ${typedInput.query ?? "unknown"}`);
			renderToolResultIfExists(ctx, parts, id);
			break;
		}
		case "mcp__conductor__AskUserQuestion":
		case "AskUserQuestion": {
			const typedInput = input as {
				questions: Array<{ question: string; options?: string[] }>;
			};
			parts.push("## Question for User");
			for (const q of typedInput.questions ?? []) {
				parts.push(`**${q.question}**`);
				if (q.options?.length) {
					parts.push(
						q.options
							.map(
								(
									opt: string | { label: string; description?: string },
									i: number,
								) => {
									if (typeof opt === "string") return `${i + 1}. ${opt}`;
									return `${i + 1}. **${opt.label}**${opt.description ? ` — ${opt.description}` : ""}`;
								},
							)
							.join("\n"),
					);
				}
			}
			break;
		}
		case "EnterPlanMode": {
			parts.push("## Entering Plan Mode");
			parts.push(
				"*Switching to planning mode to design implementation approach...*",
			);
			break;
		}
		case "ExitPlanMode": {
			const typedInput = input as { plan?: string };
			parts.push("## Implementation Plan");
			if (typedInput.plan) {
				// Render the plan as markdown (it's already formatted)
				parts.push(typedInput.plan);
			}
			break;
		}
		default: {
			const str =
				typeof input === "string" ? input : JSON.stringify(input, null, 2);
			parts.push(`## Tool use: ${name}`);
			parts.push(formatCodeBlock(maskText(ctx, str.trim())));
			break;
		}
	}
}

function renderToolResultIfExists(
	ctx: RenderContext,
	parts: string[],
	toolUseId: string,
): void {
	if (ctx.skipToolOutputs) return;
	const result = ctx.toolResults.get(toolUseId);
	if (!result) return;

	const content = result.content;
	let textContent: string | null = null;

	if (typeof content === "string") {
		textContent = content;
	} else if (Array.isArray(content)) {
		// Extract text items from array content (images are skipped - not portable in markdown)
		const textParts = content
			.filter(
				(item): item is { type: "text"; text: string } =>
					typeof item === "object" &&
					item !== null &&
					item.type === "text" &&
					typeof (item as { text?: string }).text === "string",
			)
			.map((item) => item.text);

		if (textParts.length > 0) {
			textContent = textParts.join("\n\n");
		}
	}

	if (textContent) {
		const cleanedContent = cleanToolResultContent(textContent);
		if (cleanedContent.trim()) {
			parts.push("<details><summary>Output</summary>");
			const formatted = formatCodeBlock(maskText(ctx, cleanedContent.trim()));
			parts.push(
				ctx.protect?.(formatted, "tool output", textContent) ?? formatted,
			);
			parts.push("</details>");
		}
	}
}

function cleanToolResultContent(content: string): string {
	// Remove system reminders from tool results
	return content
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
		.trim();
}

function getFileExtension(filePath: string | undefined): string {
	if (!filePath) return "";
	const parts = filePath.split(".");
	if (parts.length > 1) {
		const ext = parts[parts.length - 1] ?? "";
		// Map common extensions
		const extMap: Record<string, string> = {
			ts: "typescript",
			tsx: "typescript",
			js: "javascript",
			jsx: "javascript",
			py: "python",
			rb: "ruby",
			yml: "yaml",
			md: "markdown",
		};
		return extMap[ext] ?? ext;
	}
	return "";
}

function formatToolPath(ctx: RenderContext, path: string | undefined): string {
	if (!path) return "unknown";
	return maskPath(ctx, path);
}

/**
 * Mask paths and sensitive info by:
 * 1. Replacing cwd with "."
 * 2. Replacing $HOME with ~
 * 3. Replacing username with <user>
 */
function maskPath(ctx: RenderContext, path: string): string {
	let masked = path;

	// First replace cwd (more specific) before homeDir (more general)
	if (ctx.cwd) {
		masked = masked.replaceAll(ctx.cwd, ".");
	}

	// Then replace home directory with ~
	if (ctx.homeDir) {
		masked = masked.replaceAll(ctx.homeDir, "~");
	}

	// Finally replace username with <user>
	if (ctx.username) {
		masked = masked.replaceAll(ctx.username, "<user>");
	}

	return masked;
}

/**
 * Mask all paths in text content (for bash output, etc.)
 */
function maskText(ctx: RenderContext, text: string): string {
	return maskPath(ctx, text);
}
