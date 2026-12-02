import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as v from "valibot";
import { type ForkMarkdownLinks, forkNotice } from "../../common/forks";
import type { ProtectText } from "../../common/secrets";
import { readFirstLine } from "../first-line";
import { type JsonlWarning, parseJsonl, withJsonlWarnings } from "../jsonl";
import { trimForkHistory, turnAnchors } from "./forks";
import {
	type RenderOptions,
	type RenderSubagentSession,
	renderFromLines,
} from "./markdown";
import { type CodexCliLine, codexCliLineSchema } from "./models";

interface SessionEntry {
	id: string;
	parentId: string | null;
	agentNickname: string | undefined;
	agentRole: string | undefined;
	path: string;
}

interface SessionIndex {
	childrenByParent: Map<string, SessionEntry[]>;
	byPath: Map<string, SessionEntry>;
	byId: Map<string, SessionEntry>;
}

/**
 * Reuses one session index per sessions root across a single bulk export, so
 * discovery (subagent filtering) and rendering share the same tree walk
 * instead of each render re-walking and re-reading every session file.
 * Scoped to the caller: create one per export and let it go out of scope
 * when the export finishes. Relationships are a snapshot of that export;
 * create a fresh context for the next one to see additions, removals, and
 * reparenting. Memory is O(number of sessions): only compact parsed relation
 * metadata (ids, parent ids, paths, agent labels) is retained, not raw
 * headers or transcript contents.
 */
export interface SessionDiscoveryContext {
	indexByRoot: Map<string, SessionIndex>;
	rootDir?: string;
}

export function createSessionDiscoveryContext(
	rootDir?: string,
): SessionDiscoveryContext {
	return {
		indexByRoot: new Map(),
		...(rootDir ? { rootDir: resolve(rootDir) } : {}),
	};
}

const sessionRelationLineSchema = v.looseObject({
	type: v.literal("session_meta"),
	payload: v.looseObject({
		id: v.string(),
		agent_nickname: v.optional(v.string()),
		agent_role: v.optional(v.string()),
		parent_thread_id: v.optional(v.string()),
		forked_from_id: v.optional(v.string()),
		source: v.optional(
			v.union([
				v.string(),
				v.looseObject({
					subagent: v.optional(
						v.union([
							v.string(),
							v.looseObject({
								thread_spawn: v.optional(
									v.looseObject({
										parent_thread_id: v.optional(v.string()),
									}),
								),
							}),
						]),
					),
				}),
			]),
		),
	}),
});

export function parseJsonlFromPath(
	filePath: string,
	warnings?: JsonlWarning[],
): CodexCliLine[] {
	return parseJsonl(filePath, codexCliLineSchema, warnings);
}

export function renderMarkdownFromPath(
	filePath: string,
	context?: SessionDiscoveryContext,
	strict = false,
	protect?: ProtectText,
	skipToolOutputs = false,
	forkLinks?: ForkMarkdownLinks,
): string {
	const rootPath = resolve(filePath);
	const parsed = new Map<string, ParsedSession>();
	const readSession = (path: string): ParsedSession => {
		const cached = parsed.get(path);
		if (cached) return cached;
		const warnings: JsonlWarning[] = [];
		const lines = parseJsonlFromPath(path, strict ? undefined : warnings);
		const result = { lines, warnings };
		parsed.set(path, result);
		return result;
	};

	const { lines, warnings: rootWarnings } = readSession(rootPath);
	const warnings = [...rootWarnings];
	const anchors = new Set(forkLinks?.anchors);
	const options: RenderOptions = { protect, skipToolOutputs, anchors };
	const sessionId = getSessionId(lines);
	let displayLines = lines;
	if (sessionId) {
		const sessionsRoot = findSessionsRoot(rootPath);
		const index = getSessionIndex(sessionsRoot, context);
		const findSource = (id: string): string | undefined => {
			const source = index.byId.get(id);
			const inputRoot = context?.rootDir;
			if (source || !inputRoot || inputRoot === sessionsRoot)
				return source?.path;
			return getSessionIndex(inputRoot, context).byId.get(id)?.path;
		};
		const views = new Map<string, SessionView>();
		const getView = (path: string): SessionView => {
			const cached = views.get(path);
			if (cached) return cached;
			const result = sessionView(path, findSource, readSession);
			views.set(path, result);
			return result;
		};
		const getNotice = ({ fork }: SessionView): string | undefined => {
			if (!fork) return;
			const { id, path, anchor } = fork;
			if (!path) return forkNotice(id);
			const local = path === rootPath;
			const destination = local ? "#" : forkLinks?.linkToSession(path);
			if (!destination) return forkNotice(id);
			const hasAnchor =
				anchor &&
				[...turnAnchors(getView(path).lines).values()].includes(anchor);
			if (local && hasAnchor) anchors.add(anchor);
			const href = hasAnchor
				? local
					? `#${anchor}`
					: (forkLinks?.linkToSession(path, anchor) ?? destination)
				: destination;
			return forkNotice(id, href);
		};
		const rootView = getView(rootPath);
		displayLines = rootView.lines;
		options.forkNotice = getNotice(rootView);
		options.rootSessionId = sessionId;
		options.subagentSessions = getDescendantSessions(index, sessionId).map(
			(session): RenderSubagentSession => {
				const path = session.path;
				const view = getView(path);
				warnings.push(...readSession(path).warnings);
				return {
					id: session.id,
					parentId: session.parentId,
					agentNickname: session.agentNickname,
					agentRole: session.agentRole,
					lines: view.lines,
					forkNotice: getNotice(view),
				};
			},
		);
	}

	if (
		warnings.length &&
		!lines.some(
			(line) =>
				line.type === "response_item" &&
				line.payload.type === "message" &&
				(line.payload.role === "user" || line.payload.role === "assistant"),
		) &&
		!warnings.some((warning) => warning.recoveredText)
	) {
		throw new Error(`No usable conversation in ${filePath}`);
	}
	return withJsonlWarnings(
		renderFromLines(displayLines, options),
		warnings,
		protect,
	);
}

export function renderMarkdownFromJson(
	json: unknown,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	const lines = v.parse(v.array(codexCliLineSchema), json);
	const forkSource = forkSourceId(lines);
	return renderFromLines(lines, {
		protect,
		skipToolOutputs,
		forkNotice: forkSource ? forkNotice(forkSource) : undefined,
	});
}

interface ParsedSession {
	lines: CodexCliLine[];
	warnings: JsonlWarning[];
}

interface SessionView {
	lines: CodexCliLine[];
	fork?: { id: string; path?: string; anchor?: string };
}

function forkSourceId(lines: CodexCliLine[]): string | undefined {
	const meta = lines.find((line) => line.type === "session_meta");
	const value = meta?.payload.forked_from_id;
	return typeof value === "string" && value ? value : undefined;
}

function sessionView(
	path: string,
	findSource: (id: string) => string | undefined,
	readSession: (path: string) => ParsedSession,
): SessionView {
	const session = readSession(path);
	const id = forkSourceId(session.lines);
	if (!id) return { lines: session.lines };

	try {
		const parentPath = findSource(id);
		if (!parentPath || parentPath === path)
			return { lines: session.lines, fork: { id } };

		const source = readSession(parentPath);
		if (!session.warnings.length && !source.warnings.length) {
			const { lines, anchor } = trimForkHistory(session.lines, source.lines);
			return {
				lines,
				fork: { id, path: parentPath, ...(anchor ? { anchor } : {}) },
			};
		}
		return { lines: session.lines, fork: { id, path: parentPath } };
	} catch {
		// The source transcript disappeared or couldn't be read.
		return { lines: session.lines, fork: { id } };
	}
}

function getSessionId(lines: CodexCliLine[]): string | null {
	for (const line of lines) {
		if (line.type === "session_meta" && line.payload.id) {
			return line.payload.id;
		}
	}

	return null;
}

export function isSubagentSessionPath(
	filePath: string,
	context?: SessionDiscoveryContext,
): boolean {
	if (!context) return readSessionRelation(filePath)?.parentId != null;
	const index = getSessionIndex(findSessionsRoot(filePath), context);
	return index.byPath.get(resolve(filePath))?.parentId != null;
}

function getDescendantSessions(
	index: SessionIndex,
	sessionId: string,
): SessionEntry[] {
	const descendants: SessionEntry[] = [];
	const queue = [sessionId];
	const seenIds = new Set(queue);

	while (queue.length > 0) {
		const parentId = queue.shift();
		if (!parentId) continue;
		for (const child of index.childrenByParent.get(parentId) ?? []) {
			if (seenIds.has(child.id)) continue;
			seenIds.add(child.id);
			descendants.push(child);
			queue.push(child.id);
		}
	}

	return descendants;
}

function findSessionsRoot(filePath: string): string {
	const dir = dirname(resolve(filePath));
	let current = dir;

	while (true) {
		if (basename(current) === "sessions") return current;
		const parent = dirname(current);
		if (parent === current) return dir;
		current = parent;
	}
}

function getSessionIndex(
	rootDir: string,
	context?: SessionDiscoveryContext,
): SessionIndex {
	// Without a shared context, rewalk fresh every call so additions,
	// removals, and reparenting stay visible to standalone library calls.
	// With a context, build the index once per root and reuse it for the
	// rest of that context's lifetime (one bulk export); a new context
	// (the next export) sees fresh discovery again.
	const cached = context?.indexByRoot.get(rootDir);
	if (cached) return cached;

	const childrenByParent = new Map<string, SessionEntry[]>();
	const byPath = new Map<string, SessionEntry>();
	const byId = new Map<string, SessionEntry>();
	for (const path of collectJsonlFiles(rootDir)) {
		const relation = readSessionRelation(path);
		if (!relation) continue;
		const session = { ...relation, path };
		byPath.set(resolve(path), session);
		byId.set(session.id, session);
		if (!relation.parentId) continue;
		const children = childrenByParent.get(relation.parentId) ?? [];
		children.push(session);
		childrenByParent.set(relation.parentId, children);
	}

	const index = { childrenByParent, byPath, byId };
	context?.indexByRoot.set(rootDir, index);
	return index;
}

function collectJsonlFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...collectJsonlFiles(path));
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			files.push(path);
		}
	}

	return files;
}

function readSessionRelation(
	filePath: string,
): Omit<SessionEntry, "path"> | null {
	const firstLine = readFirstLine(filePath);
	if (!firstLine) return null;

	try {
		const line = v.parse(sessionRelationLineSchema, JSON.parse(firstLine));
		const { payload } = line;
		const source =
			typeof payload.source === "object" ? payload.source : undefined;
		const subagent =
			typeof source?.subagent === "object" ? source.subagent : undefined;
		const relatedParentId =
			payload.parent_thread_id ??
			subagent?.thread_spawn?.parent_thread_id ??
			null;
		const isForkedSubagent =
			source?.subagent || payload.agent_nickname || payload.agent_role;
		const parentId =
			payload.forked_from_id && !isForkedSubagent ? null : relatedParentId;

		return {
			id: payload.id,
			parentId,
			agentNickname: payload.agent_nickname,
			agentRole: payload.agent_role,
		};
	} catch {
		return null;
	}
}
