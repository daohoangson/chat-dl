import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { type ForkMarkdownLinks, forkNotice } from "../../common/forks";
import { visibleMessageAnchor } from "./markdown";
import { isAssistantLine, isUserLine, type JsonlLine } from "./models";

interface ForkSource {
	id: string;
	lastUuid: string | undefined;
	inheritedCount: number;
}

function messageLines(lines: JsonlLine[]) {
	return lines.flatMap((line, index) => {
		if (!isUserLine(line) && !isAssistantLine(line)) return [];
		const { uuid, sessionId } = line;
		return [{ line, index, uuid, sessionId }];
	});
}

export function readForkContext(
	lines: JsonlLine[],
): Omit<ForkSource, "inheritedCount"> | undefined {
	const ref = lines.find((line) => line.type === "fork-context-ref");
	if (!ref) return undefined;
	const { parentSessionId, parentLastUuid } = ref;
	if (typeof parentSessionId !== "string" || !parentSessionId) return undefined;
	return {
		id: parentSessionId,
		lastUuid: typeof parentLastUuid === "string" ? parentLastUuid : undefined,
	};
}

function readForkSource(
	sessionId: string,
	lines: JsonlLine[],
	messages: ReturnType<typeof messageLines>,
): ForkSource | undefined {
	const ref = readForkContext(lines);
	if (ref && ref.id !== sessionId) {
		return {
			...ref,
			inheritedCount: ref.lastUuid
				? messages.findIndex(({ uuid }) => uuid === ref.lastUuid) + 1
				: 0,
		};
	}

	// Copied messages retain their original sessionId. The last inherited
	// message identifies the direct source when a fork was itself forked.
	const firstOwn = messages.findIndex(
		(message) => message.sessionId === sessionId,
	);
	if (firstOwn <= 0) return undefined;
	const last = messages[firstOwn - 1];
	if (
		typeof last?.sessionId !== "string" ||
		typeof last.uuid !== "string" ||
		messages
			.slice(0, firstOwn)
			.some((message) => typeof message.sessionId !== "string")
	) {
		return undefined;
	}
	return {
		id: last.sessionId,
		lastUuid: last.uuid,
		inheritedCount: firstOwn,
	};
}

function findParentPath(
	path: string,
	id: string,
	links: ForkMarkdownLinks | undefined,
): string | undefined {
	if (!/^[\w-]+$/.test(id)) return undefined;
	const indexed = links?.findClaudeSession(id);
	if (indexed) return indexed;
	const dir = dirname(resolve(path));
	const sibling = resolve(dir, `${id}.jsonl`);
	if (existsSync(sibling)) return sibling;
	let current = dir;
	while (true) {
		const next = dirname(current);
		if (next === current) return undefined;
		if (basename(current) === "subagents") {
			const project = resolve(next, "..", `${id}.jsonl`);
			return existsSync(project) ? project : undefined;
		}
		current = next;
	}
}

export function resolveFork(
	path: string,
	lines: JsonlLine[],
	readParent: (path: string) => JsonlLine[] | undefined,
	links: ForkMarkdownLinks | undefined,
): { lines: JsonlLine[]; notice: string } | undefined {
	const messages = messageLines(lines);
	const source = readForkSource(basename(path, ".jsonl"), lines, messages);
	if (!source) return undefined;

	const parentPath = findParentPath(path, source.id, links);
	const parent = parentPath ? readParent(parentPath) : undefined;
	if (!parentPath || !parent) return { lines, notice: forkNotice(source.id) };

	const parentMessages = messageLines(parent);
	const parentSource = readForkSource(source.id, parent, parentMessages);
	const cutoff = source.lastUuid
		? parentMessages.findIndex(({ uuid }) => uuid === source.lastUuid)
		: -1;
	const target = parentMessages[cutoff]?.line;
	const anchor =
		target && cutoff >= (parentSource?.inheritedCount ?? 0)
			? visibleMessageAnchor(target)
			: undefined;
	const inherited = messages.slice(0, source.inheritedCount);
	const verified =
		inherited.length > 0 &&
		cutoff === inherited.length - 1 &&
		inherited.every(({ line, uuid }, index) => {
			const other = parentMessages[index];
			return (
				typeof uuid === "string" &&
				uuid === other?.uuid &&
				line.type === other.line.type
			);
		});
	const lastInherited = verified ? inherited.at(-1)?.index : undefined;
	return {
		lines: lastInherited === undefined ? lines : lines.slice(lastInherited + 1),
		notice: forkNotice(source.id, links?.linkToSession(parentPath, anchor)),
	};
}
