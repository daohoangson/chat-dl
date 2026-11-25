import { existsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hasAntigravitySessionFilename } from "../../common/url";

export interface AntigravityMetadata {
	id: string;
	title?: string | undefined;
	workspaceUris?: string[] | undefined;
	lastModifiedTime?: string | undefined;
	parentId?: string | undefined;
}

interface SummaryRow {
	title: unknown;
	workspace_uris: unknown;
	last_modified_time: unknown;
	parent_conversation_id: unknown;
}

const nilSessionId = "00000000-0000-0000-0000-000000000000";

export function openReadOnly(path: string): DatabaseSync {
	const sqliteModule = ["node", "sqlite"].join(":");
	const { DatabaseSync } = require(
		sqliteModule,
	) as typeof import("node:sqlite");
	return new DatabaseSync(path, { readOnly: true });
}

export function readCatalog(path: string): AntigravityMetadata {
	const id = basename(path).slice(0, -3);
	return (
		withCatalog(path, (db) => {
			const row = db
				.prepare(
					`SELECT title, workspace_uris, last_modified_time, parent_conversation_id
					FROM conversation_summaries WHERE conversation_id = ?`,
				)
				.get(id) as SummaryRow | undefined;
			const title = row?.title;
			const modified = row?.last_modified_time;
			const parentId =
				parseRelatedId(row?.parent_conversation_id, id) ??
				readParentRelation(db, id);
			return {
				id,
				title: typeof title === "string" ? title : undefined,
				workspaceUris: readWorkspaceUris(row?.workspace_uris),
				lastModifiedTime: typeof modified === "string" ? modified : undefined,
				parentId,
			};
		}) ?? { id }
	);
}

export function listChildPaths(path: string): string[] {
	const id = basename(path).slice(0, -3);
	return (
		withCatalog(path, (db) => {
			const childIds = new Set<string>();
			const summaries = db
				.prepare(
					"SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?",
				)
				.all(id) as { conversation_id: unknown }[];
			for (const { conversation_id } of summaries) {
				const childId = parseRelatedId(conversation_id, id);
				if (childId) childIds.add(childId);
			}

			// Some children have a database and a recorded relation but no summary.
			if (hasParentTable(db)) {
				const relations = db
					.prepare(
						`SELECT p.conversation_id, s.parent_conversation_id
						FROM conversation_parents p
						LEFT JOIN conversation_summaries s ON s.conversation_id = p.conversation_id
						WHERE p.parent_id = ?`,
					)
					.all(id) as {
					conversation_id: unknown;
					parent_conversation_id: unknown;
				}[];
				for (const { conversation_id, parent_conversation_id } of relations) {
					const childId = parseRelatedId(conversation_id, id);
					if (childId && !parseRelatedId(parent_conversation_id, childId)) {
						childIds.add(childId);
					}
				}
			}

			return [...childIds]
				.sort()
				.map((childId) => join(dirname(path), `${childId}.db`))
				.filter((childPath) =>
					statSync(childPath, { throwIfNoEntry: false })?.isFile(),
				);
		}) ?? []
	);
}

function withCatalog<T>(
	path: string,
	query: (db: DatabaseSync) => T,
): T | undefined {
	if (basename(dirname(path)) !== "conversations") return;
	const catalog = join(dirname(path), "..", "conversation_summaries.db");
	if (!existsSync(catalog)) return;
	try {
		const db = openReadOnly(catalog);
		try {
			return query(db);
		} finally {
			db.close();
		}
	} catch {
		// The summary catalog is optional when exporting individual databases.
		return;
	}
}

function hasParentTable(db: DatabaseSync): boolean {
	return Boolean(
		db
			.prepare(
				"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'conversation_parents'",
			)
			.get(),
	);
}

function readParentRelation(db: DatabaseSync, id: string): string | undefined {
	if (!hasParentTable(db)) return;
	const row = db
		.prepare(
			"SELECT parent_id FROM conversation_parents WHERE conversation_id = ?",
		)
		.get(id) as { parent_id: unknown } | undefined;
	return parseRelatedId(row?.parent_id, id);
}

function parseRelatedId(value: unknown, ownId: string): string | undefined {
	if (
		typeof value === "string" &&
		value !== nilSessionId &&
		value.toLowerCase() !== ownId.toLowerCase() &&
		!/[\\/]/.test(value) &&
		hasAntigravitySessionFilename(`${value}.db`)
	) {
		return value;
	}
	return undefined;
}

function readWorkspaceUris(value: unknown): string[] | undefined {
	if (typeof value !== "string") return;
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			Array.isArray(parsed) &&
			parsed.every((uri) => typeof uri === "string")
		) {
			return parsed;
		}
	} catch {
		return;
	}
	return undefined;
}
