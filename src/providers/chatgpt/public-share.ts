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

// The rich viewer can render these per-turn destinations even when the
// source Markdown is blank. Conversation-wide approvedUrls are not citations.
function hasSourceLinks(references: unknown): boolean {
	return (
		Array.isArray(references) &&
		references.some((reference) => {
			if (!isRecord(reference)) return false;
			const { data } = reference;
			if (!isRecord(data)) return false;
			const { safe_urls: urls } = data;
			return (
				Array.isArray(urls) &&
				urls.some(
					(url) => typeof url === "string" && /^https?:\/\//i.test(url.trim()),
				)
			);
		})
	);
}

function omittedContentMarker(url: string, omitted: string): string {
	const { origin, pathname } = new URL(url);
	const publicPath = /^\/share\/[a-z\d_-]+\/?$/i;
	// Do not use payload targets, such as sandbox paths or asset URLs.
	// Use the original public share, without its query or fragment.
	return origin === "https://chatgpt.com" && publicPath.test(pathname)
		? `[${omitted} omitted; view the original ChatGPT share](${origin}${pathname})`
		: `[${omitted} omitted; see the original ChatGPT share.]`;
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
		const { markdown, references } = isRecord(source)
			? source
			: { markdown: undefined, references: undefined };
		const sourceMarkdown =
			role === "assistant" && nonblank(markdown) ? markdown : undefined;
		const text = sourceMarkdown ?? content;
		if (text != null && typeof text !== "string") {
			throw new Error(`Invalid text in ChatGPT public share turn ${index + 1}`);
		}
		const hasAttachments =
			hasAttachment(sharedImages, "fileId") ||
			hasAttachment(publicGeneratedImages, "key") ||
			hasAttachment(publicPythonFiles, "fileId");
		const parts = [];
		if (nonblank(text)) parts.push(text);
		const hasOmittedLinks =
			sourceMarkdown === undefined &&
			nonblank(text) &&
			hasSourceLinks(references);
		if (hasAttachments || hasOmittedLinks) {
			const omitted = hasAttachments
				? hasOmittedLinks
					? "Attachments and source links"
					: "Attachments"
				: "Source links";
			parts.push(omittedContentMarker(url, omitted));
		}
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
