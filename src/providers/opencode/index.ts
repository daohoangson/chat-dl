import type { ProtectText } from "../../common/secrets";
import { renderFromConversation } from "./markdown";
import type {
	OpenCodeConversation,
	OpenCodeData,
	OpenCodeMessage,
	OpenCodePart,
	OpenCodeSession,
} from "./models";

export type { OpenCodeSession } from "./models";

type Row = OpenCodeData & {
	agent?: unknown;
	cost?: unknown;
	data?: unknown;
	directory?: unknown;
	id?: unknown;
	message_id?: unknown;
	model?: unknown;
	parent_id?: unknown;
	time_created?: unknown;
	time_updated?: unknown;
	title?: unknown;
	tokens_cache_read?: unknown;
	tokens_cache_write?: unknown;
	tokens_input?: unknown;
	tokens_output?: unknown;
	tokens_reasoning?: unknown;
};
type Database = import("node:sqlite").DatabaseSync;

const sqliteModule = ["node", "sqlite"].join(":");
const { DatabaseSync } = require(sqliteModule) as typeof import("node:sqlite");

export function isOpenCodeDatabasePath(filePath: string): boolean {
	return /(?:^|[\\/])opencode(?:-[a-z0-9._-]+)?\.db$/i.test(filePath);
}

export function renderMarkdownFromPath(
	filePath: string,
	sessionId: string,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	return renderFromConversation(
		readSessionFromPath(filePath, sessionId),
		protect,
		skipToolOutputs,
	);
}

export function readSessionFromPath(
	filePath: string,
	sessionId: string,
): OpenCodeConversation {
	const database = new DatabaseSync(filePath, { readOnly: true });
	try {
		const session = readSession(database, sessionId);
		const messages = readMessages(database, sessionId);
		return { session, messages };
	} finally {
		database.close();
	}
}

// OpenCode moved its storage to session_v2 / session_message / session_part
// (the v1 session / message / part tables stopped being written). Read v2
// first and fall back to v1 for sessions that only exist there.
const V2_SESSION_SQL = `SELECT v.*, COALESCE(v.title, s.title, v.slug) AS title
	FROM session_v2 v LEFT JOIN session s ON s.id = v.id`;

export function listSessionsFromPath(filePath: string): OpenCodeSession[] {
	const database = new DatabaseSync(filePath, { readOnly: true });
	try {
		const sessions = new Map<string, OpenCodeSession>();
		if (hasTable(database, "session_v2")) {
			for (const row of query(database, V2_SESSION_SQL)) {
				const session = toSession(row);
				sessions.set(session.id, session);
			}
		}
		if (hasTable(database, "session")) {
			for (const row of query(database, "SELECT * FROM session")) {
				const session = toSession(row);
				if (!sessions.has(session.id)) sessions.set(session.id, session);
			}
		}
		return [...sessions.values()].sort(
			(a, b) =>
				b.timeUpdated - a.timeUpdated ||
				(a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
		);
	} finally {
		database.close();
	}
}

function readSession(database: Database, sessionId: string): OpenCodeSession {
	const row =
		(hasTable(database, "session_v2")
			? query(database, `${V2_SESSION_SQL} WHERE v.id = ?`, sessionId)[0]
			: undefined) ??
		(hasTable(database, "session")
			? query(database, "SELECT * FROM session WHERE id = ?", sessionId)[0]
			: undefined);
	if (!row) throw new Error(`OpenCode session not found: ${sessionId}`);
	return toSession(row);
}

function readMessages(
	database: Database,
	sessionId: string,
): OpenCodeMessage[] {
	if (
		hasTable(database, "session_message") &&
		query(
			database,
			"SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1",
			sessionId,
		).length > 0
	) {
		return readMessagesV2(database, sessionId);
	}
	return readMessagesV1(database, sessionId);
}

type Json = Record<string, unknown>;

function field(value: unknown, key: string): unknown {
	return isRecord(value) ? value[key] : undefined;
}

function readMessagesV2(
	database: Database,
	sessionId: string,
): OpenCodeMessage[] {
	const partsByMessage = new Map<string, OpenCodePart[]>();
	for (const row of query(
		database,
		"SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal",
		sessionId,
	)) {
		const messageId = requiredString(row.message_id, "session_part.message_id");
		const parts = partsByMessage.get(messageId) ?? [];
		parts.push(
			toPartV2(parseJsonRecord(row.data, "session_part.data") as Json),
		);
		partsByMessage.set(messageId, parts);
	}

	const messages: OpenCodeMessage[] = [];
	for (const row of query(
		database,
		"SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq",
		sessionId,
	)) {
		const id = requiredString(row.id, "session_message.id");
		const data = parseJsonRecord(row.data, "session_message.data") as Json;
		const timeCreated = number(row.time_created);
		const type = (row as Json)["type"];
		if (type === "user") {
			const parts: OpenCodePart[] = [];
			const text = data["text"];
			if (typeof text === "string" && text) parts.push({ type: "text", text });
			const files = data["files"];
			if (Array.isArray(files)) {
				for (const file of files.filter(isRecord))
					parts.push({ ...(file as OpenCodeData), type: "file" });
			}
			messages.push({ id, role: "user", timeCreated, data: {}, parts });
		} else if (type === "assistant") {
			const error = data["error"];
			const content = data["content"];
			messages.push({
				id,
				role: "assistant",
				timeCreated,
				data: {
					modelID: field(data["model"], "id"),
					providerID: field(data["model"], "providerID"),
					error: isRecord(error) ? error["message"] : error,
				},
				parts:
					partsByMessage.get(id) ??
					(Array.isArray(content)
						? content.filter(isRecord).map(toPartV2)
						: []),
			});
		} else if (type === "compaction") {
			const summary = data["summary"];
			if (typeof summary === "string" && summary)
				messages.push({
					id,
					role: "assistant",
					timeCreated,
					data: {},
					parts: [
						{
							type: "text",
							text: `**Context compacted.** Summary:\n\n${summary}`,
						},
					],
				});
		}
		// system, synthetic, idle and model-switched rows are bookkeeping.
	}
	return messages;
}

function toPartV2(part: Json): OpenCodePart {
	const type = requiredString(part["type"], "session_part.data.type");
	if (type !== "tool") return { ...(part as OpenCodeData), type };
	const state: Json = isRecord(part["state"]) ? { ...part["state"] } : {};
	const content = state["content"];
	if (state["output"] === undefined && Array.isArray(content)) {
		state["output"] = content
			.map((item) => field(item, "text"))
			.filter((text): text is string => typeof text === "string" && !!text)
			.join("\n");
	}
	const error = state["error"];
	if (isRecord(error)) state["error"] = error["message"];
	return {
		...(part as OpenCodeData),
		type,
		tool: part["tool"] ?? part["name"],
		state,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasTable(database: Database, name: string): boolean {
	return (
		query(
			database,
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
			name,
		).length > 0
	);
}

function readMessagesV1(
	database: Database,
	sessionId: string,
): OpenCodeMessage[] {
	const partsByMessage = new Map<string, OpenCodePart[]>();
	for (const row of query(
		database,
		"SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id",
		sessionId,
	)) {
		const messageId = requiredString(row.message_id, "part.message_id");
		const parts = partsByMessage.get(messageId) ?? [];
		parts.push(toPart(row.data));
		partsByMessage.set(messageId, parts);
	}

	return query(
		database,
		"SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id",
		sessionId,
	).map((row) => {
		const data = parseJsonRecord(row.data, "message.data");
		const role = requiredRole(data.role);
		const id = requiredString(row.id, "message.id");
		return {
			id,
			role,
			timeCreated: number(row.time_created),
			data,
			parts: partsByMessage.get(id) ?? [],
		};
	});
}

function toSession(row: Row): OpenCodeSession {
	return {
		id: requiredString(row.id, "session.id"),
		title: requiredString(row.title, "session.title"),
		directory: requiredString(row.directory, "session.directory"),
		parentId: stringOrNull(row.parent_id),
		timeCreated: number(row.time_created),
		timeUpdated: number(row.time_updated),
		agent: stringOrNull(row.agent),
		model: jsonRecordOrNull(row.model, "session.model"),
		cost: number(row.cost),
		tokens: {
			input: number(row.tokens_input),
			output: number(row.tokens_output),
			reasoning: number(row.tokens_reasoning),
			cacheRead: number(row.tokens_cache_read),
			cacheWrite: number(row.tokens_cache_write),
		},
	};
}

function toPart(value: unknown): OpenCodePart {
	const part = parseJsonRecord(value, "part.data");
	return { ...part, type: requiredString(part.type, "part.data.type") };
}

function query(
	database: Database,
	sql: string,
	...parameters: Array<null | number | bigint | string | Uint8Array>
): Row[] {
	return rows(database.prepare(sql).all(...parameters));
}

function rows(value: unknown): Row[] {
	if (!Array.isArray(value)) throw new Error("Unexpected SQLite query result");
	return value.map((row) => {
		if (typeof row !== "object" || row === null || Array.isArray(row)) {
			throw new Error("Unexpected SQLite row");
		}
		return row as Row;
	});
}

function parseJsonRecord(value: unknown, label: string): OpenCodeData {
	if (typeof value !== "string")
		throw new Error(`Expected ${label} to be JSON text`);
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			throw new Error(`Expected ${label} to be a JSON object`);
		}
		return parsed as OpenCodeData;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Expected"))
			throw error;
		throw new Error(
			`Invalid ${label}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

function jsonRecordOrNull(value: unknown, label: string): OpenCodeData | null {
	if (value === null || value === undefined) return null;
	return parseJsonRecord(value, label);
}

function requiredRole(value: unknown): "user" | "assistant" {
	if (value === "user" || value === "assistant") return value;
	throw new Error(`Unsupported OpenCode message role: ${String(value)}`);
}

function requiredString(value: unknown, label: string): string {
	if (typeof value === "string" && value) return value;
	throw new Error(`Expected ${label} to be a non-empty string`);
}

function stringOrNull(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function number(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
