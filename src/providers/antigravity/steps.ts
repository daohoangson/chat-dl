import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	AntigravityAttachment,
	AntigravityStep,
	AntigravityUsage,
} from "./models";
import type { ProtoMessage } from "./protobuf";

export function readTimestamp(message?: ProtoMessage): string | undefined {
	if (!message) return;
	const seconds = message.number(1) ?? 0;
	const nanos = message.number(2) ?? 0;
	const date = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
	return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function readUsage(
	message?: ProtoMessage,
): AntigravityUsage | undefined {
	if (!message) return;
	return {
		inputTokens: message.number(2) ?? 0,
		outputTokens: message.number(3) ?? 0,
		cacheWriteTokens: message.number(4) ?? 0,
		cacheReadTokens: message.number(5) ?? 0,
		reasoningTokens: message.number(9) ?? 0,
	};
}

export function addUsage(
	total: AntigravityUsage,
	usage: AntigravityUsage,
): void {
	total.inputTokens += usage.inputTokens;
	total.outputTokens += usage.outputTokens;
	total.cacheWriteTokens += usage.cacheWriteTokens;
	total.cacheReadTokens += usage.cacheReadTokens;
	total.reasoningTokens += usage.reasoningTokens;
}

// CortexStep payloads and the nested fields below follow the protobuf
// descriptors shipped in Antigravity's language server.
export function readStep(
	index: number,
	type: unknown,
	step: ProtoMessage,
	metadata: ProtoMessage | undefined,
	timestamp: string | undefined,
	model?: string,
): AntigravityStep[] {
	const base = { index, timestamp };
	switch (type) {
		case 14: {
			// User input
			const input = step.message(19);
			if (!input) throw new Error("Missing user input");
			const items = input.messages(3);
			const text =
				input.text(2) ||
				items.map((item) => item.text(1) ?? "").join("") ||
				input.text(1) ||
				"";
			const files = items.flatMap((item) => readScope(item.message(2)));
			const attachments = [
				...files,
				...input.messages(9).map(readMedia),
				...input.messages(5).map((image) => ({
					label: image.text(2) || "Image",
					name: image.text(3),
					path: localPath(image.text(4)),
				})),
			];
			return text || attachments.length
				? [
						{
							...base,
							type: "user",
							text,
							attachments: attachments.length ? attachments : undefined,
						},
					]
				: [];
		}
		case 15: {
			// Planner response
			const response = step.message(20);
			if (!response) throw new Error("Missing planner response");
			const result: AntigravityStep[] = [];
			const thinking = response.number(5) ? undefined : response.text(3);
			const text = response.text(8) || response.text(1) || "";
			const attachments = response.messages(20).map(readMedia);
			if (thinking)
				result.push({ ...base, type: "reasoning", text: thinking, model });
			if (text || attachments.length) {
				result.push({
					...base,
					type: "assistant",
					text,
					model,
					attachments: attachments.length ? attachments : undefined,
				});
			}
			for (const call of response.messages(7)) {
				const attachments = call.messages(10).map(readMedia);
				result.push({
					...base,
					type: "tool_call",
					...toolIdentity(call),
					input: call.text(3) ?? call.text(4) ?? "",
					attachments: attachments.length ? attachments : undefined,
				});
			}
			return result;
		}
		case 17: {
			// Error message
			const error = step.message(24)?.message(3);
			const text = error?.text(1) || error?.text(2);
			if (!text) throw new Error("Missing error message");
			return [{ ...base, type: "error", text }];
		}
		case 23: {
			// Context checkpoint
			const text = step
				.message(30)
				?.text(5)
				?.replace(/^\s*<summary>|<\/summary>\s*$/g, "")
				.trim();
			if (!text) throw new Error("Missing checkpoint summary");
			return [{ ...base, type: "checkpoint", text }];
		}
		case 132: {
			// Generic tool result
			const result = step.message(140)?.message(2);
			if (!result) return [];
			const output = result.text(1) ?? "";
			const attachments = result.messages(4).map(readMedia);
			const fullOutput = localPath(result.text(7));
			if (fullOutput)
				attachments.push({ label: "Full tool output", path: fullOutput });
			return output || attachments.length
				? [
						{
							...base,
							type: "tool_result",
							...toolIdentity(metadata?.message(4)),
							output,
							attachments: attachments.length ? attachments : undefined,
						},
					]
				: [];
		}
		case 101: // System message
			return [];
		default:
			throw new Error(
				`Unsupported step type ${typeof type === "number" ? type : "(invalid)"}`,
			);
	}
}

function toolIdentity(call?: ProtoMessage): { id: string; name: string } {
	return { id: call?.text(1) ?? "", name: call?.text(2) || "Unknown tool" };
}

function readMedia(media: ProtoMessage): AntigravityAttachment {
	return {
		label: media.text(1) || "Media",
		name: media.text(9) || media.text(4),
		path: localPath(media.text(5)),
	};
}

function readScope(scope?: ProtoMessage): AntigravityAttachment[] {
	const file = scope?.message(1);
	const directory = scope?.message(2);
	const range = scope?.message(10);
	const path = localPath(
		file?.text(5) ||
			file?.text(1) ||
			directory?.text(5) ||
			directory?.text(1) ||
			range?.text(1),
	);
	return path ? [{ label: directory ? "Directory" : "File", path }] : [];
}

function localPath(uri?: string): string | undefined {
	if (!uri) return;
	if (isAbsolute(uri)) return uri;
	try {
		return fileURLToPath(uri);
	} catch {
		// Markdown references local assets only. Never fetch the URI.
		return;
	}
}
