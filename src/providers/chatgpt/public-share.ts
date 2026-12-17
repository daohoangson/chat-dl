import type { Message } from "./models";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function hasAttachment(records: unknown, idKey: string): boolean {
	return (
		Array.isArray(records) &&
		records.some((record) => isRecord(record) && nonblank(record[idKey]))
	);
}

function attachmentMarker(url: string): string {
	const { origin, pathname } = new URL(url);
	const publicPath = /^\/share\/[a-z\d_-]+\/?$/i;
	// Do not use attachment targets: they can be sandbox paths or asset URLs.
	// Use the original public share, without its query or fragment.
	return origin === "https://chatgpt.com" && publicPath.test(pathname)
		? `[Attachments omitted; view the original ChatGPT share](${origin}${pathname})`
		: "[Attachments omitted; see the original ChatGPT share.]";
}

export function normalizePublicShare(
	messages: unknown[],
	url: string,
): Message[] {
	return messages.map((message, index) => {
		if (!isRecord(message)) {
			throw new Error(`Invalid ChatGPT public share turn ${index + 1}`);
		}
		const {
			id,
			role,
			content,
			source,
			sharedImages,
			publicGeneratedImages,
			publicPythonFiles,
		} = message;
		if (!nonblank(id) || (role !== "user" && role !== "assistant")) {
			throw new Error(`Invalid ChatGPT public share turn ${index + 1}`);
		}
		const { markdown } = isRecord(source) ? source : { markdown: undefined };
		const text =
			role === "assistant" && nonblank(markdown) ? markdown : content;
		if (text != null && typeof text !== "string") {
			throw new Error(`Invalid text in ChatGPT public share turn ${index + 1}`);
		}
		const hasAttachments =
			hasAttachment(sharedImages, "fileId") ||
			hasAttachment(publicGeneratedImages, "key") ||
			hasAttachment(publicPythonFiles, "fileId");
		const parts = [];
		if (nonblank(text)) parts.push(text);
		if (hasAttachments) parts.push(attachmentMarker(url));
		if (parts.length === 0) {
			throw new Error(
				`ChatGPT public share turn ${index + 1} has no text or recognized attachments`,
			);
		}
		return {
			id,
			author: role === "assistant" ? { role, metadata: {} } : { role },
			content: { content_type: "text", parts: [parts.join("\n\n")] },
			metadata: {},
		};
	});
}
