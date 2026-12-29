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
import { estimateCost } from "../src/providers/antigravity/pricing";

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

function numberField(number: number, value: number): Buffer {
	return Buffer.concat([varint(number * 8), varint(value)]);
}

test("Antigravity prices mixed requests using separate uncached and cache-read counts", () => {
	const stats = {
		inputTokens: 1_000,
		cacheReadTokens: 2_000,
		cacheWriteTokens: 0,
		outputTokens: 100,
		reasoningTokens: 40,
	};
	const estimate = estimateCost([
		{ stats, modelName: "Gemini 4 Neon (High)" },
		{ stats, modelId: "gemini-4-hydrogen-tiered-high" },
		{ stats, modelName: "Unpriced model" },
		{
			stats: { ...stats, cacheWriteTokens: 1 },
			modelName: "Gemini 4 Neon (High)",
		},
	]);
	assert.ok(estimate?.usd !== undefined);
	assert.ok(Math.abs(estimate.usd - 0.0072) < 1e-10);
	assert.deepEqual(estimate.excludedModels, [
		"Gemini 4 Neon (High)",
		"Unpriced model",
	]);
	assert.deepEqual(estimateCost([{ stats }]), {
		usd: undefined,
		excludedModels: ["unknown model"],
	});
});

test("Antigravity estimates Gemini Helium by ID or display name", () => {
	const stats = {
		inputTokens: 100_000,
		cacheReadTokens: 200_000,
		cacheWriteTokens: 0,
		outputTokens: 100_000,
		reasoningTokens: 40_000,
	};
	for (const model of [
		{ modelId: "models/gemini-helium-tiered-high" },
		{ modelName: "Gemini Helium (High)" },
	]) {
		const estimate = estimateCost([{ ...model, stats }]);
		assert.ok(estimate?.usd !== undefined, JSON.stringify(model));
		assert.ok(Math.abs(estimate.usd - 0.915) < 1e-10);
		assert.deepEqual(estimate.excludedModels, []);
	}
});

test("Antigravity applies Gemini price changes and context tiers per request", () => {
	const stats = {
		inputTokens: 100_000,
		cacheReadTokens: 100_000,
		cacheWriteTokens: 0,
		outputTokens: 10_000,
		reasoningTokens: 0,
	};
	const cases = [
		{
			modelId: "gemini-4-carbon-tiered-high",
			timestamp: "2026-11-30T23:59:59Z",
			usd: 0.31,
		},
		{
			modelName: "Gemini 4 Argon (Medium)",
			timestamp: "2026-12-01T00:00:00Z",
			usd: 0.62,
		},
		{
			modelId: "gemini-3.8-flash",
			timestamp: "2026-12-31T23:59:59Z",
			usd: 0.12,
		},
		{
			modelId: "gemini-3.8-flash",
			timestamp: "2027-01-01T00:00:00Z",
			usd: 0.24,
		},
		{ modelId: "gemini-3.7-flash", usd: 0.12 },
		{
			modelId: "gemini-3.6-flash",
			timestamp: "2026-12-31T23:59:59Z",
			usd: 0.12,
		},
		{
			modelId: "gemini-3.6-flash",
			timestamp: "2027-01-01T00:00:00Z",
			usd: 0.24,
		},
		{ modelId: "gemini-3.1-pro-preview", usd: 0.34 },
		{
			modelName: "Gemini 3.1 Pro (High)",
			cacheReadTokens: 100_001,
			usd: 0.6200004,
		},
	];
	for (const { cacheReadTokens, usd, ...request } of cases) {
		const actual = estimateCost([
			{
				...request,
				stats: {
					...stats,
					cacheReadTokens: cacheReadTokens ?? stats.cacheReadTokens,
				},
			},
		])?.usd;
		assert.ok(
			actual !== undefined && Math.abs(actual - usd) < 1e-10,
			JSON.stringify(request),
		);
	}
});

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
		CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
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
	const date = new Date("2026-01-01T00:00:00Z");
	const timestamp = field(1, numberField(1, date.getTime() / 1_000));
	const usage = Buffer.concat([
		numberField(1, 1532),
		numberField(2, 120),
		numberField(3, 54),
		numberField(5, 10),
		field(7, "message-1"),
		numberField(9, 4),
	]);
	database
		.prepare("INSERT INTO gen_metadata VALUES (0, ?)")
		.run(
			field(
				1,
				Buffer.concat([
					field(4, usage),
					field(19, "gemini-4-neon"),
					field(21, "Synthetic Model"),
				]),
			),
		);
	insert.run(
		5,
		15,
		Buffer.concat([
			field(5, Buffer.concat([timestamp, field(9, usage)])),
			field(
				20,
				Buffer.concat([
					field(8, answer),
					field(3, "Check the synthetic records."),
				]),
			),
		]),
	);
	insert.run(
		4,
		132,
		Buffer.concat([
			field(5, field(4, tool)),
			field(
				140,
				field(
					2,
					Buffer.concat([
						field(1, `synthetic-output ${outputSecret}`),
						field(7, "file:///synthetic-output.txt"),
					]),
				),
			),
		]),
	);
	insert.run(3, 15, field(20, field(7, tool)));
	insert.run(2, 14, field(19, field(2, `Authorization: Bearer ${userSecret}`)));
	insert.run(
		1,
		14,
		Buffer.concat([
			field(5, timestamp),
			field(
				19,
				Buffer.concat([
					field(3, field(1, prompt)),
					field(
						9,
						Buffer.concat([
							field(1, "image/jpeg"),
							field(9, "synthetic-image.jpg"),
						]),
					),
				]),
			),
		]),
	);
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
	assert.deepEqual(envelope.json.usage, {
		inputTokens: 120,
		outputTokens: 54,
		cacheWriteTokens: 0,
		cacheReadTokens: 10,
		reasoningTokens: 4,
	});
	assert.ok(Math.abs(envelope.json.estimatedCost.usd - 0.0011715) < 1e-10);
	assert.deepEqual(envelope.json.estimatedCost.excludedModels, []);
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
	assert.match(directMarkdown, /\*\*Created\*\* 2026-01-01 00:00:00 UTC/);
	assert.match(directMarkdown, /## Human — 2026-01-01 00:00:00 UTC/);
	assert.match(directMarkdown, /## Assistant \(Synthetic Model\)/);
	assert.match(directMarkdown, /<summary>Reasoning \(Synthetic Model\)/);
	assert.match(directMarkdown, /synthetic-image\.jpg/);
	assert.match(directMarkdown, /Full tool output.*synthetic-output\.txt/);
	assert.match(directMarkdown, /\*\*Reasoning tokens\*\* 4/);
	assert.match(
		directMarkdown,
		/\*\*Estimated API cost \(USD\)\*\* \$0\.0011715/,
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
	const datedOutput = join(output, "workspace", "2026-01-01");
	assert.deepEqual(readdirSync(datedOutput), [`${id}.md`]);
	const bulkMarkdown = readFileSync(join(datedOutput, `${id}.md`), "utf8");
	assert.ok(bulkMarkdown.includes(userSecret));
	assert.match(bulkMarkdown, /synthetic-input/);
	assert.doesNotMatch(bulkMarkdown, /synthetic-output/);
	assert.match(bulkMarkdown, /synthetic-image\.jpg/);

	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	const copied = join(root, `${id}.db`);
	copyFileSync(input, copied);
	assert.equal(
		runCli("url2md", copied),
		directMarkdown
			.replace("Synthetic Antigravity session\n\n", "")
			.replace("\n- **Last modified** 2026-01-01 00:00:00 UTC", ""),
	);

	insert.run(
		7,
		23,
		Buffer.concat([
			field(
				5,
				field(
					9,
					Buffer.concat([
						numberField(1, 1532),
						numberField(2, 30),
						numberField(3, 6),
						numberField(5, 1_000),
						field(7, "checkpoint-1"),
					]),
				),
			),
			field(30, field(5, "<summary>\nSynthetic checkpoint\n</summary>")),
		]),
	);
	insert.run(
		8,
		17,
		field(24, field(3, field(1, `Quota reached\npassword=${userSecret}`))),
	);
	insert.run(9, 17, field(24, field(3, field(2, "Synthetic timeout"))));
	runCli("url2json", input, "-o", exportedJson);
	const { json } = JSON.parse(readFileSync(exportedJson, "utf8"));
	assert.equal(json.usage.cacheReadTokens, 1_010);
	assert.equal(json.usage.inputTokens, 150);
	assert.deepEqual(json.estimatedCost.excludedModels, []);
	const withEvents = runCli("url2md", input);
	assert.equal(runCli("json2md", "-i", exportedJson), withEvents);
	assert.match(
		withEvents,
		/<summary>Context checkpoint<\/summary>\n\nSynthetic checkpoint\n\n<\/details>/,
	);
	assert.match(withEvents, /\[Output redacted/);
	assert.ok(!withEvents.includes(userSecret));
	assert.match(withEvents, /> \*\*Error:\*\* Synthetic timeout/);
	assert.doesNotMatch(withEvents, /Conversion warnings/);

	insert.run(0, 14, Buffer.from([255]));
	insert.run(6, 999, Buffer.from([8, 1]));
	const recovered = runCli("url2md", input);
	assert.match(recovered, /Inspect the synthetic fixture/);
	assert.match(recovered, /## Conversion warnings/);
	assert.match(recovered, /step 0 — Invalid protobuf varint/);
	assert.match(recovered, /step 6 — Unsupported step type 999/);
	const warned = spawnSync(process.execPath, [...cli, "url2md", input], {
		cwd: join(__dirname, ".."),
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	assert.match(
		warned.stderr,
		/Warning: Antigravity session \S+ step 6: Unsupported step type 999/,
	);
	const invalidJson = spawnSync(process.execPath, [...cli, "url2json", input], {
		cwd: join(__dirname, ".."),
		encoding: "utf8",
	});
	assert.equal(invalidJson.status, 1);
	assert.equal(invalidJson.stdout, "");
	assert.match(invalidJson.stderr, /step 0: Invalid protobuf varint/);
});
