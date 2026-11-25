import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const cli = process.env.CHAT_DL_TEST_BUILT
	? ["dist/chat-dl.js"]
	: ["--import", "tsx", "src/bin/chat-dl.ts"];

function runCli(...args: string[]): string {
	const result = spawnSync(process.execPath, [...cli, ...args], {
		cwd: join(__dirname, ".."),
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	return result.stdout;
}

function varint(value: number): Buffer {
	const bytes: number[] = [];
	while (value >= 128) {
		bytes.push((value % 128) + 128);
		value = Math.floor(value / 128);
	}
	bytes.push(value);
	return Buffer.from(bytes);
}

function field(number: number, value: string | Buffer): Buffer {
	const bytes = typeof value === "string" ? Buffer.from(value) : value;
	return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

test("Antigravity exports ordered SQLite steps, including uncheckpointed WAL rows", (t) => {
	const root = mkdtempSync(join(tmpdir(), "chat-dl-antigravity-"));
	const inputDir = join(root, ".gemini", "antigravity", "conversations");
	const id = "10000000-1234-5678-9abc-100000000000";
	const input = join(inputDir, `${id}.db`);
	const output = join(root, "markdown");
	const exportedJson = join(root, "conversation.json");
	mkdirSync(inputDir, { recursive: true });
	const catalog = new DatabaseSync(
		join(inputDir, "..", "conversation_summaries.db"),
	);
	try {
		catalog.exec(`CREATE TABLE conversation_summaries (
			conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
			last_modified_time TEXT, parent_conversation_id TEXT
		)`);
		catalog
			.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)")
			.run(
				id,
				"Synthetic Antigravity session",
				'["file:///workspace"]',
				"2026-01-01T00:00:00Z",
				"",
			);
	} finally {
		catalog.close();
	}
	const database = new DatabaseSync(input);
	t.after(() => {
		database.close();
		rmSync(root, { recursive: true, force: true });
	});

	database.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		CREATE TABLE trajectory_meta (
			trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER
		);
		CREATE TABLE steps (
			idx INTEGER NOT NULL UNIQUE, step_type INTEGER NOT NULL, status INTEGER NOT NULL DEFAULT 3,
			has_subtrajectory NUMERIC NOT NULL DEFAULT false, metadata BLOB, error_details BLOB,
			permissions BLOB, task_details BLOB, render_info BLOB,
			step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0
		);
	`);
	database
		.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)")
		.run(id, id);
	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	const insert = database.prepare(
		"INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)",
	);
	const prompt = "Inspect the synthetic fixture.";
	const answer = `The SQLite session contains a test conversation.\n${"synthetic detail\n".repeat(32_768)}`;
	const userSecret = `ghp_${"a1".repeat(18)}`;
	const outputSecret = `ghp_${"b2".repeat(18)}`;
	const tool = Buffer.concat([
		field(1, "call-1"),
		field(2, "run_command"),
		field(3, JSON.stringify({ command: "echo synthetic-input" })),
	]);
	insert.run(5, 15, field(20, field(8, answer)));
	insert.run(
		4,
		132,
		Buffer.concat([
			field(5, field(4, tool)),
			field(140, field(2, field(1, `synthetic-output ${outputSecret}`))),
		]),
	);
	insert.run(3, 15, field(20, field(7, tool)));
	insert.run(2, 14, field(19, field(2, `Authorization: Bearer ${userSecret}`)));
	insert.run(1, 14, field(19, field(3, field(1, prompt))));
	assert.ok(statSync(`${input}-wal`).size > 0);
	writeFileSync(join(inputDir, `${id}.pb`), "legacy data");

	runCli("url2json", input, "-o", exportedJson);
	const exported = readFileSync(exportedJson, "utf8");
	assert.equal(runCli("url2json", input), exported);
	const envelope = JSON.parse(exported);
	assert.equal(envelope.provider, "antigravity");
	assert.equal(envelope.json.id, id);
	assert.equal(envelope.json.title, "Synthetic Antigravity session");
	assert.deepEqual(envelope.json.workspaceUris, ["file:///workspace"]);
	assert.ok(exported.includes(userSecret) && exported.includes(outputSecret));

	const directMarkdown = runCli("url2md", input);
	assert.equal(runCli("json2md", "-i", exportedJson), directMarkdown);
	assert.match(
		directMarkdown,
		/Inspect the synthetic fixture\.[\s\S]+Message redacted[\s\S]+synthetic-input[\s\S]+Output redacted[\s\S]+The SQLite session contains a test conversation\./,
	);
	assert.ok(
		!directMarkdown.includes(userSecret) &&
			!directMarkdown.includes(outputSecret),
	);

	const oldDate = new Date("2000-01-01");
	utimesSync(input, oldDate, oldDate);
	runCli(
		"dir2md",
		inputDir,
		"--provider",
		"antigravity",
		"--since",
		"2001-01-01",
		"--skip-tool-outputs",
		"--no-redact",
		"-o",
		output,
	);
	assert.deepEqual(readdirSync(output), [`${id}.md`]);
	const bulkMarkdown = readFileSync(join(output, `${id}.md`), "utf8");
	assert.ok(bulkMarkdown.includes(userSecret));
	assert.match(bulkMarkdown, /synthetic-input/);
	assert.doesNotMatch(bulkMarkdown, /synthetic-output/);

	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	const copied = join(root, `${id}.db`);
	copyFileSync(input, copied);
	assert.equal(
		runCli("url2md", copied),
		directMarkdown.replace("Synthetic Antigravity session\n\n", ""),
	);
});
