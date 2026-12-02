export interface ForkMarkdownLinks {
	messageAnchors?: ReadonlySet<string> | undefined;
	findClaudeSession(id: string): string | undefined;
	linkToSession(path: string, anchor?: string): string | undefined;
}

export function markdownAnchor(id: string): string {
	return `<a id="${encodeURIComponent(id)}"></a>`;
}

export function forkNotice(id: string, href?: string): string {
	const label = `\`${id.replaceAll("`", "'").replace(/\s+/g, " ")}\``;
	return `**Forked from** ${href ? `[${label}](${href})` : label}`;
}
