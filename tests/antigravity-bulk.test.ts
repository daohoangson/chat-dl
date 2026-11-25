import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

function protobufVarint(value: number): Buffer {
	const bytes: number[] = [];
	while (value >= 128) {
		bytes.push((value % 128) | 128);
		value = Math.floor(value / 128);
	}
	return Buffer.from([...bytes, value]);
}

function protobufMessage(field: number, value: Buffer): Buffer {
	return Buffer.concat([
		protobufVarint(field * 8 + 2),
		protobufVarint(value.length),
		value,
	]);
}

function session(path: string, id: string) {
	const database = new DatabaseSync(path);
	try {
		database.exec(`CREATE TABLE trajectory_meta (
			trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER
		);
		CREATE TABLE steps (
			idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER,
			step_payload BLOB, metadata BLOB, status INTEGER DEFAULT 3,
			has_subtrajectory NUMERIC DEFAULT false, error_details BLOB,
			permissions BLOB, task_details BLOB, render_info BLOB
		);
		CREATE TABLE gen_metadata (
			idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0
		)`);
		database
			.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)")
			.run(id, id);
		const seconds = Date.parse("2026-01-02T01:00:00Z") / 1000;
		const metadata = protobufMessage(
			1,
			Buffer.concat([Buffer.from([8]), protobufVarint(seconds)]),
		);
		const payload = Buffer.concat([
			protobufMessage(5, metadata),
			protobufMessage(
				19,
				protobufMessage(2, Buffer.from("Inspect inventory.")),
			),
		]);
		database
			.prepare(
				"INSERT INTO steps (idx, step_type, step_format, step_payload, metadata) VALUES (0, 14, 0, ?, ?)",
			)
			.run(payload, metadata);
	} finally {
		database.close();
	}
}

test("dir2md matches Antigravity metadata and keeps child-only selections reachable", (t) => {
	const root = mkdtempSync(join(tmpdir(), "chat-dl-antigravity-bulk-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const input = join(root, ".gemini", "antigravity", "conversations");
	mkdirSync(input, { recursive: true });
	const parentId = "00000000-0000-4000-8000-000000000000";
	const childId = "00000000-0000-4000-8000-000000000001";
	const orphanId = "00000000-0000-4000-8000-000000000002";
	const missingParentId = "00000000-0000-4000-8000-000000000003";
	const copiedAt = new Date("2026-12-01T00:00:00Z");
	for (const id of [parentId, childId, orphanId]) {
		const path = join(input, `${id}.db`);
		session(path, id);
		utimesSync(path, copiedAt, copiedAt);
	}

	const catalog = new DatabaseSync(
		join(input, "..", "conversation_summaries.db"),
	);
	try {
		catalog.exec(`CREATE TABLE conversation_summaries (
			conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
			last_modified_time TEXT, parent_conversation_id TEXT
		)`);
		const insert = catalog.prepare(
			"INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)",
		);
		const workspace = '["file:///projects/Workspace%20Only"]';
		insert.run(parentId, "Parent title", workspace, "2026-10-03T00:00:00Z", "");
		insert.run(
			childId,
			"Inventory helper",
			workspace,
			"2026-10-04T00:00:00Z",
			parentId,
		);
		insert.run(
			orphanId,
			"Orphan title",
			workspace,
			"2026-10-02T00:00:00Z",
			missingParentId,
		);
	} finally {
		catalog.close();
	}

	const cli = process.env.CHAT_DL_TEST_BUILT
		? ["dist/chat-dl.js"]
		: ["--import", "tsx", "src/bin/chat-dl.ts"];
	function exportSessions(
		name: string,
		match: string,
		...options: string[]
	): string[] {
		const output = join(root, name);
		const result = spawnSync(
			process.execPath,
			[...cli, "dir2md", input, "-o", output, "--match", match, ...options],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		return readdirSync(
			join(output, "projects-Workspace Only", "2026-01-02"),
		).sort();
	}

	assert.deepEqual(
		exportSessions(
			"workspace",
			"workspace only",
			"--until",
			"2026-10-05",
			"--limit",
			"2",
		),
		[`${parentId}.md`, `${orphanId}.md`],
	);
	assert.deepEqual(exportSessions("child", "inventory helper"), [
		`${childId}.md`,
	]);
});
