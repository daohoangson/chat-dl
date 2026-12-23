import { formatCodeBlock, formatToolInput } from "../../common/markdown";
import type { ProtectText } from "../../common/secrets";
import type {
	AntigravityConversation,
	AntigravityCost,
	AntigravityStep,
} from "./models";

export function renderConversation(
	conversation: AntigravityConversation,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	const markdown = ["# Antigravity"];
	if (conversation.title) {
		markdown.push(
			protect?.(conversation.title, "human message") ?? conversation.title,
		);
	}
	const createdAt = formatTimestamp(conversation.createdAt);
	const lastModified = formatTimestamp(conversation.lastModifiedTime);
	const dates = [
		createdAt && `- **Created** ${createdAt}`,
		lastModified && `- **Last modified** ${lastModified}`,
	].filter(Boolean);
	if (dates.length) markdown.push(dates.join("\n"));

	for (const step of conversation.steps) {
		if (step.type === "tool_result" && skipToolOutputs) continue;
		renderStep(markdown, step, protect);
	}

	if (conversation.children?.length) {
		markdown.push("## Subagents");
		for (const child of conversation.children) {
			const label = child.title || child.id;
			const summary = summaryText(label);
			const protectedSummary =
				protect?.(summary, "human message", label) ?? summary;
			markdown.push(
				`<details><summary>Subagent — ${protectedSummary}</summary>`,
			);
			if (child.title) markdown.push(inlineCode(child.id));
			if (child.parentId && child.parentId !== conversation.id) {
				markdown.push(`**Parent** ${inlineCode(child.parentId)}`);
			}
			if (child.prompt) {
				markdown.push(
					"**Prompt**",
					protect?.(child.prompt, "human message") ?? child.prompt,
				);
			}
			if (child.response) markdown.push("**Response**", child.response);
			markdown.push("</details>");
		}
	}

	if (conversation.usage) {
		const {
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			reasoningTokens,
		} = conversation.usage;
		const summary = [
			tokenCount("Input tokens", inputTokens),
			tokenCount("Output tokens", outputTokens),
			tokenCount("Cache read tokens", cacheReadTokens),
			tokenCount("Cache write tokens", cacheWriteTokens),
			tokenCount("Reasoning tokens", reasoningTokens),
		];
		if (conversation.estimatedCost)
			summary.push(formatCost(conversation.estimatedCost));
		markdown.push("## Usage Summary", summary.join("\n"));
	}

	if (conversation.warnings?.length) {
		markdown.push(
			"## Conversion warnings",
			conversation.warnings
				.map(
					({ sessionId, index, message }) =>
						`- Session ${inlineCode(sessionId)}${index === undefined ? "" : ` step ${index}`} — ${inlineText(message)}`,
				)
				.join("\n"),
		);
	}
	return markdown.join("\n\n");
}

function renderStep(
	markdown: string[],
	step: AntigravityStep,
	protect?: ProtectText,
): void {
	const timestamp = formatTimestamp(step.timestamp);
	const suffix = timestamp ? ` — ${timestamp}` : "";
	const protectKind =
		step.type === "tool_result" || step.type === "error"
			? "tool output"
			: "human message";
	switch (step.type) {
		case "user":
			markdown.push(`## Human${suffix}`);
			if (step.text)
				markdown.push(protect?.(step.text, protectKind) ?? step.text);
			break;
		case "assistant":
			markdown.push(
				`## Assistant${step.model ? ` (${inlineText(step.model)})` : ""}${suffix}`,
			);
			if (step.text) markdown.push(step.text);
			break;
		case "reasoning": {
			const model = step.model ? ` (${summaryText(step.model)})` : "";
			markdown.push(
				`<details><summary>Reasoning${model}${suffix}</summary>`,
				step.text,
				"</details>",
			);
			break;
		}
		case "checkpoint":
			markdown.push(
				`<details><summary>Context checkpoint${suffix}</summary>`,
				protect?.(step.text, protectKind) ?? step.text,
				"</details>",
			);
			break;
		case "error": {
			const block = `> **Error${suffix}:** ${step.text.trim().replaceAll("\n", "\n> ")}`;
			markdown.push(protect?.(block, protectKind, step.text) ?? block);
			break;
		}
		case "tool_call":
			markdown.push(`### Tool call: ${inlineText(step.name)}${suffix}`);
			if (step.input) markdown.push(formatToolInput(step.input, "json"));
			break;
		case "tool_result":
			markdown.push(`### Tool result: ${inlineText(step.name)}${suffix}`);
			if (step.output) {
				const block = formatCodeBlock(step.output);
				markdown.push(protect?.(block, protectKind, step.output) ?? block);
			}
			break;
	}
	for (const attachment of step.attachments ?? []) {
		const { label, name, path } = attachment;
		const details = [
			...new Set(
				[name, path].filter((value): value is string => Boolean(value)),
			),
		];
		const text = `**Attachment** ${inlineText(label)}${details.length ? ` — ${details.map(inlineCode).join(" · ")}` : ""}`;
		const raw = [label, ...details].join("\n");
		markdown.push(protect?.(text, protectKind, raw) ?? text);
	}
}

function formatTimestamp(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const date = new Date(value);
	if (!Number.isFinite(date.getTime())) return undefined;
	return date
		.toISOString()
		.replace("T", " ")
		.replace(/\.\d{3}Z$/, " UTC");
}

function tokenCount(label: string, value: number): string {
	return `- **${label}** ${value.toLocaleString("en-US")}`;
}

function formatCost({ usd, excludedModels }: AntigravityCost): string {
	const price =
		usd === undefined
			? "Unavailable"
			: usd.toLocaleString("en-US", {
					style: "currency",
					currency: "USD",
					maximumFractionDigits: usd < 0.01 ? 8 : 2,
				});
	const caveat = excludedModels.length
		? ` — excludes unpriced usage for ${excludedModels.map(inlineText).join(", ")}`
		: "";
	return `- **Estimated API cost (USD)** ${price}${caveat}`;
}

function inlineText(value: string): string {
	return value.replace(/\s+/g, " ").replace(/[\\`*[\]<>]/g, "\\$&");
}

function summaryText(value: string): string {
	return value
		.replace(/\s+/g, " ")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function inlineCode(value: string): string {
	const text = value.replace(/[\r\n]+/g, " ");
	const runs = text.match(/`+/g) ?? [];
	const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
	return `${fence} ${text} ${fence}`;
}
