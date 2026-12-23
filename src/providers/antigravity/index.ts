import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as v from "valibot";
import type { ProtectText } from "../../common/secrets";
import {
	type AntigravityMetadata,
	listChildPaths,
	openReadOnly,
	readCatalog,
} from "./catalog";
import { renderConversation } from "./markdown";
import {
	type AntigravityChild,
	type AntigravityConversation,
	type AntigravityStep,
	type AntigravityUsage,
	type AntigravityWarning,
	conversationSchema,
} from "./models";
import { type AntigravityRequestUsage, estimateCost } from "./pricing";
import { ProtoMessage } from "./protobuf";
import { addUsage, readStep, readTimestamp, readUsage } from "./steps";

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

interface SessionMetadata extends AntigravityMetadata {
	createdAt?: string | undefined;
}

function hasTable(db: DatabaseSync, name: string): boolean {
	return Boolean(
		db
			.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
			.get(name),
	);
}

function readTrajectory(db: DatabaseSync): ProtoMessage | undefined {
	if (!hasTable(db, "trajectory_metadata_blob")) return;
	const row = db
		.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1")
		.get() as { data: unknown } | undefined;
	return row?.data instanceof Uint8Array
		? new ProtoMessage(row.data)
		: undefined;
}

function readDatabaseMetadata(
	db: DatabaseSync,
	metadata: SessionMetadata,
): { initialPrompt?: string } {
	const trajectory = readTrajectory(db);
	const createdAt = readTimestamp(trajectory?.message(2));
	const workspaceUris = trajectory?.texts(7);
	if (createdAt) metadata.createdAt = createdAt;
	if (!metadata.workspaceUris?.length && workspaceUris?.length)
		metadata.workspaceUris = workspaceUris;
	const initialPrompt = trajectory?.message(8)?.text(3);
	return initialPrompt ? { initialPrompt } : {};
}

export function readSessionMetadata(path: string): SessionMetadata {
	const metadata: SessionMetadata = readCatalog(path);
	try {
		const db = openReadOnly(path);
		try {
			readDatabaseMetadata(db, metadata);
			if (!metadata.createdAt) {
				const row = db
					.prepare(
						"SELECT step_payload FROM steps WHERE step_format = 0 ORDER BY idx LIMIT 1",
					)
					.get() as { step_payload: unknown } | undefined;
				if (row?.step_payload instanceof Uint8Array) {
					metadata.createdAt = readTimestamp(
						new ProtoMessage(row.step_payload).message(5)?.message(1),
					);
				}
			}
		} finally {
			db.close();
		}
	} catch {
		// Discovery still lists a damaged database so the export can report it.
	}
	return metadata;
}

interface GenerationModel {
	id: string | undefined;
	name: string;
}

function readModels(db: DatabaseSync): Map<string, GenerationModel> {
	const models = new Map<string, GenerationModel>();
	if (!hasTable(db, "gen_metadata")) return models;
	const rows = db
		.prepare("SELECT data FROM gen_metadata ORDER BY idx")
		.iterate() as Iterable<{ data: unknown }>;
	for (const { data } of rows) {
		if (!(data instanceof Uint8Array)) continue;
		const model = new ProtoMessage(data).message(1);
		const messageId = model?.message(4)?.text(7);
		const id = model?.text(19);
		const name = model?.text(21) || model?.text(22) || id;
		if (messageId && name) models.set(messageId, { id, name });
	}
	return models;
}

function recordIssue(
	warnings: AntigravityWarning[] | undefined,
	issue: AntigravityWarning,
): void {
	if (!warnings) throw new Error(formatIssue(issue));
	warnings.push(issue);
}

function formatIssue({
	sessionId,
	index,
	message,
}: AntigravityWarning): string {
	const step = index === undefined ? "" : ` step ${index}`;
	return `Antigravity session ${sessionId}${step}: ${message}`;
}

interface SessionData {
	metadata: SessionMetadata;
	initialPrompt?: string | undefined;
	steps: AntigravityStep[];
	usage: Map<string, AntigravityRequestUsage>;
}

function readOne(path: string, warnings?: AntigravityWarning[]): SessionData {
	const metadata: SessionMetadata = readCatalog(path);
	const { id: sessionId } = metadata;
	const db = openReadOnly(path);
	const steps: AntigravityStep[] = [];
	const usage = new Map<string, AntigravityRequestUsage>();
	let initialPrompt: string | undefined;
	try {
		db.exec("BEGIN");
		try {
			({ initialPrompt } = readDatabaseMetadata(db, metadata));
		} catch {
			recordIssue(warnings, {
				sessionId,
				message: "Could not decode session metadata",
			});
		}
		let models = new Map<string, GenerationModel>();
		try {
			models = readModels(db);
		} catch {
			recordIssue(warnings, {
				sessionId,
				message: "Could not decode model names",
			});
		}
		// Checkpoints name their model only by the numeric ID used in responses.
		const modelsByNumber = new Map<number, Partial<GenerationModel>>();
		const rows = db.prepare(sessionStepsQuery).iterate() as Iterable<
			Record<string, unknown>
		>;
		for (const { idx, step_format, step_type, step_payload } of rows) {
			const index =
				typeof idx === "number" && Number.isSafeInteger(idx) && idx >= 0
					? idx
					: undefined;
			try {
				if (index === undefined) throw new Error("Invalid step index");
				if (step_format !== 0) throw new Error("Unsupported step format");
				if (!(step_payload instanceof Uint8Array))
					throw new Error("Missing protobuf payload");
				const step = new ProtoMessage(step_payload);
				const stepMetadata = step.message(5);
				const timestamp = readTimestamp(stepMetadata?.message(1));
				metadata.createdAt ??= timestamp;
				const modelUsage =
					step_type === 15 || step_type === 23
						? stepMetadata?.message(9)
						: undefined;
				const messageId = modelUsage?.text(7);
				const modelInfo =
					step_type === 15 ? stepMetadata?.message(24) : undefined;
				const modelNumber = modelUsage?.number(1);
				const generationModel =
					(messageId ? models.get(messageId) : undefined) ??
					(step_type === 23 && modelNumber !== undefined
						? modelsByNumber.get(modelNumber)
						: undefined);
				const model =
					generationModel?.name ??
					(modelInfo?.text(20) || modelInfo?.text(8) || modelInfo?.text(12));
				if (step_type === 15 && modelNumber !== undefined && model)
					modelsByNumber.set(modelNumber, {
						id: generationModel?.id,
						name: model,
					});
				for (const entry of readStep(
					index,
					step_type,
					step,
					stepMetadata,
					timestamp,
					model,
				))
					steps.push(entry);
				const counts = readUsage(modelUsage);
				if (counts) {
					usage.set(messageId || `${sessionId}:${index}`, {
						stats: counts,
						modelName: model,
						modelId: generationModel?.id,
						timestamp,
					});
				}
			} catch (error) {
				recordIssue(warnings, {
					sessionId,
					index,
					message:
						error instanceof Error ? error.message : "Could not decode step",
				});
			}
		}
	} finally {
		db.close();
	}
	if (!steps.length)
		throw new Error(`No transcript steps in Antigravity session ${sessionId}`);
	return { metadata, initialPrompt, steps, usage };
}

function readConversation(
	path: string,
	recover = false,
): AntigravityConversation {
	const warnings: AntigravityWarning[] | undefined = recover ? [] : undefined;
	const root = readOne(path, warnings);
	const seen = new Set([resolve(path)]);
	const pending = listChildPaths(path);
	const children: AntigravityChild[] = [];
	for (const childPath of pending) {
		const childKey = resolve(childPath);
		if (seen.has(childKey)) continue;
		seen.add(childKey);
		for (const descendant of listChildPaths(childPath))
			pending.push(descendant);
		try {
			const child = readOne(childPath, warnings);
			const { id, parentId, title } = child.metadata;
			const prompt = child.steps.find(
				(step) => step.type === "user" && step.text,
			);
			const response = child.steps.findLast(
				(step) => step.type === "assistant" && step.text,
			);
			children.push({
				id,
				parentId,
				title,
				prompt:
					child.initialPrompt ||
					(prompt?.type === "user" ? prompt.text : undefined),
				response: response?.type === "assistant" ? response.text : undefined,
			});
			for (const [id, usage] of child.usage) root.usage.set(id, usage);
		} catch (error) {
			if (!warnings) throw error;
			recordIssue(warnings, {
				sessionId: readCatalog(childPath).id,
				message: "Could not read child session",
			});
		}
	}
	let usage: AntigravityUsage | undefined;
	for (const { stats } of root.usage.values()) {
		if (usage) addUsage(usage, stats);
		else usage = { ...stats };
	}
	return {
		...root.metadata,
		steps: root.steps,
		usage,
		estimatedCost: estimateCost(root.usage.values()),
		children: children.length ? children : undefined,
		warnings: warnings?.length ? warnings : undefined,
	};
}

export function parseJsonFromPath(path: string): AntigravityConversation {
	return readConversation(path);
}

export function renderMarkdownFromPath(
	path: string,
	protect?: ProtectText,
	skipToolOutputs = false,
): string {
	const conversation = readConversation(path, true);
	for (const warning of conversation.warnings ?? [])
		console.warn(`Warning: ${formatIssue(warning)}`);
	return renderConversation(conversation, protect, skipToolOutputs);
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
