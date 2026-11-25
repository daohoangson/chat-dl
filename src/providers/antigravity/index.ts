import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as v from "valibot";
import { formatCodeBlock, formatToolInput } from "../../common/markdown";
import type { ProtectText } from "../../common/secrets";
import {
	type AntigravityConversation,
	type AntigravityStep,
	conversationSchema,
} from "./models";
import { ProtoMessage } from "./protobuf";

function openReadOnly(path: string): DatabaseSync {
	const sqliteModule = ["node", "sqlite"].join(":");
	const { DatabaseSync } = require(
		sqliteModule,
	) as typeof import("node:sqlite");
	return new DatabaseSync(path, { readOnly: true });
}

const sessionStepsQuery =
	"SELECT idx, step_type, step_format, step_payload FROM steps ORDER BY idx";

export function isSessionDatabase(path: string): boolean {
	try {
		const db = openReadOnly(path);
		try {
			db.prepare(
				"SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 0",
			);
			db.prepare(sessionStepsQuery);
			return true;
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

function readCatalog(
	path: string,
	id: string,
): Omit<AntigravityConversation, "id" | "steps"> {
	if (basename(dirname(path)) !== "conversations") return {};
	const catalog = join(dirname(path), "..", "conversation_summaries.db");
	if (!existsSync(catalog)) return {};
	try {
		const db = openReadOnly(catalog);
		try {
			const row = db
				.prepare(
					`SELECT title, workspace_uris, last_modified_time, parent_conversation_id
				FROM conversation_summaries WHERE conversation_id = ?`,
				)
				.get(id) as Record<string, unknown> | undefined;
			if (!row) return {};
			const {
				title,
				workspace_uris: workspaceUris,
				last_modified_time: lastModifiedTime,
				parent_conversation_id: parentId,
			} = row;
			return {
				title: typeof title === "string" ? title : undefined,
				workspaceUris: readWorkspaceUris(workspaceUris),
				lastModifiedTime:
					typeof lastModifiedTime === "string" ? lastModifiedTime : undefined,
				parentId:
					typeof parentId === "string" && parentId ? parentId : undefined,
			};
		} finally {
			db.close();
		}
	} catch {
		// Copies and some installations only have the per-session database.
		return {};
	}
}

function readWorkspaceUris(value: unknown): string[] | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			Array.isArray(parsed) &&
			parsed.every((uri) => typeof uri === "string")
		) {
			return parsed;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export function parseJsonFromPath(path: string): AntigravityConversation {
	const db = openReadOnly(path);
	const steps: AntigravityStep[] = [];
	try {
		const rows = db.prepare(sessionStepsQuery).iterate() as Iterable<
			Record<string, unknown>
		>;
		for (const { idx: index, step_format, step_type, step_payload } of rows) {
			try {
				if (
					typeof index !== "number" ||
					!Number.isSafeInteger(index) ||
					index < 0
				) {
					throw new Error("Invalid step index");
				}
				if (step_format !== 0) throw new Error("Unsupported step format");
				if (!(step_payload instanceof Uint8Array)) {
					throw new Error("Missing protobuf payload");
				}
				readStep(steps, index, step_type, step_payload);
			} catch (error) {
				throw new Error(
					`Antigravity step ${index} in ${basename(path)}: ${error instanceof Error ? error.message : "could not decode"}`,
				);
			}
		}
	} finally {
		db.close();
	}

	if (!steps.length)
		throw new Error(`No transcript steps in ${basename(path)}`);
	const id = basename(path).slice(0, -3);
	return { id, ...readCatalog(path, id), steps };
}

// Field numbers come from the Cortex step descriptors in Antigravity's
// language server. System messages contain runtime context for the model.
function readStep(
	steps: AntigravityStep[],
	index: number,
	type: unknown,
	bytes: Uint8Array,
): void {
	switch (type) {
		case 14: {
			// User input
			const input = new ProtoMessage(bytes).message(19);
			if (!input) throw new Error("Missing user input");
			const text =
				input.text(2) ||
				input
					.messages(3)
					.map((item) => item.text(1) ?? "")
					.join("") ||
				input.text(1);
			if (text) steps.push({ index, type: "user", text });
			break;
		}
		case 15: {
			// Planner response
			const response = new ProtoMessage(bytes).message(20);
			if (!response) throw new Error("Missing planner response");
			const text = response.text(8) || response.text(1);
			if (text) steps.push({ index, type: "assistant", text });
			for (const call of response.messages(7)) {
				steps.push({
					index,
					type: "tool_call",
					...toolIdentity(call),
					input: call.text(3) ?? call.text(4) ?? "",
				});
			}
			break;
		}
		case 132: {
			// Generic tool result
			const step = new ProtoMessage(bytes);
			const output = step.message(140)?.message(2)?.text(1);
			if (output) {
				const call = step.message(5)?.message(4);
				steps.push({
					index,
					type: "tool_result",
					...toolIdentity(call),
					output,
				});
			}
			break;
		}
		case 101: // System message
			break;
		default:
			throw new Error(`Unsupported step type ${type}`);
	}
}

function toolIdentity(call?: ProtoMessage): { id: string; name: string } {
	return { id: call?.text(1) ?? "", name: call?.text(2) || "Unknown tool" };
}

export function renderMarkdownFromPath(
	path: string,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	return renderConversation(parseJsonFromPath(path), protect, skipToolOutputs);
}

export function renderMarkdownFromJson(
	json: unknown,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	return renderConversation(
		v.parse(conversationSchema, json),
		protect,
		skipToolOutputs,
	);
}

function renderConversation(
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
	for (const step of conversation.steps) {
		switch (step.type) {
			case "user":
				markdown.push(
					"## Human",
					protect?.(step.text, "human message") ?? step.text,
				);
				break;
			case "assistant":
				markdown.push("## Assistant", step.text);
				break;
			case "tool_call":
				markdown.push(`### Tool call: ${step.name}`);
				if (step.input) markdown.push(formatToolInput(step.input, "json"));
				break;
			case "tool_result":
				if (!skipToolOutputs) {
					const block = formatCodeBlock(step.output);
					markdown.push(
						`### Tool result: ${step.name}`,
						protect?.(block, "tool output", step.output) ?? block,
					);
				}
				break;
		}
	}
	return markdown.join("\n\n");
}
