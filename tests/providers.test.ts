import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as v from "valibot";
import { renderMarkdownFromJson } from "../src/providers";
import * as claudeCode from "../src/providers/claude-code";
import * as codex from "../src/providers/codex-cli";
import { codexCliLineSchema } from "../src/providers/codex-cli/models";
import * as kiro from "../src/providers/kiro";
import * as opencode from "../src/providers/opencode";

const fixtures = join(__dirname, "fixtures");
const read = (name: string) => readFileSync(join(fixtures, name), "utf8");
function golden(name: string, actual: string) {
	assert.equal(actual.trimEnd(), read(`${name}.md`).trimEnd());
}

for (const provider of ["chatgpt", "claude", "gemini", "grok"]) {
	test(`${provider}: parses synthetic share and renders expected Markdown`, () => {
		golden(
			provider,
			renderMarkdownFromJson({
				provider,
				json: JSON.parse(read(`${provider}.json`)),
			}),
		);
	});
	test(`${provider}: rejects malformed share data`, (t) => {
		t.mock.method(console, "error", () => {});
		assert.throws(() =>
			renderMarkdownFromJson({ provider, json: { invalid: true } }),
		);
	});
}

const localProviders = [
	{ name: "claude-code", api: claudeCode, path: "claude-code/session.jsonl" },
	{ name: "codex-cli", api: codex, path: "codex-cli/sessions/root.jsonl" },
	{ name: "kiro", api: kiro, path: "kiro/messages.jsonl" },
];
for (const { name, api, path } of localProviders) {
	test(`${name}: parses JSONL and renders tools, nested fences and subagents`, () => {
		const input = join(fixtures, path);
		assert.ok(api.parseJsonlFromPath(input).length > 1);
		golden(name, api.renderMarkdownFromPath(input));
	});
	for (const malformed of ["malformed.jsonl", "invalid-schema.jsonl"]) {
		test(`${name}: rejects ${malformed}`, (t) => {
			t.mock.method(console, "error", () => {});
			assert.throws(() => api.parseJsonlFromPath(join(fixtures, malformed)));
		});
	}
}

test("JSONL conversion warns and retains conversation around invalid records", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-jsonl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.method(console, "warn", () => {});
	const cases = [
		{
			api: claudeCode,
			valid: { type: "user", message: { content: "Before" } },
			invalid: {
				type: "assistant",
				message: { content: [{ type: "future", text: "Recovered" }] },
			},
		},
		{
			api: codex,
			valid: {
				type: "response_item",
				payload: { type: "message", role: "user", content: "Before" },
			},
			invalid: {
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "future", text: "Recovered" }],
				},
			},
		},
		{
			api: kiro,
			valid: { payload: { type: "user", content: "Before" } },
			invalid: {
				payload: {
					type: "assistant",
					content: "Recovered",
					operationType: 123,
				},
			},
		},
	];
	for (const [index, { api, valid, invalid }] of cases.entries()) {
		const file = join(dir, `${index}.jsonl`);
		writeFileSync(
			file,
			[
				JSON.stringify(valid),
				JSON.stringify(invalid),
				"{broken",
				JSON.stringify({ type: "future_record" }),
			].join("\n"),
		);
		assert.throws(() => api.parseJsonlFromPath(file));
		const markdown = api.renderMarkdownFromPath(file);
		assert.match(markdown, /Before/);
		assert.match(markdown, /Recovered/);
		assert.match(markdown, /3 record\(s\)/);
		assert.match(markdown, /Malformed JSON/);
		assert.match(markdown, /record omitted/);
	}
});

test("JSONL conversion groups repeated warnings", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-jsonl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const warn = t.mock.method(console, "warn", () => {});
	const file = join(dir, "session.jsonl");
	const unknown = JSON.stringify({ type: "future_record" });
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "user", message: { content: "Hello" } }),
			unknown,
			unknown,
			"{broken",
			unknown,
		].join("\n"),
	);
	const markdown = claudeCode.renderMarkdownFromPath(file);
	assert.match(markdown, /4 record\(s\)/);
	assert.match(
		markdown,
		/session\.jsonl:2: .*future_record.* \(3 records omitted, first shown\)/,
	);
	assert.match(markdown, /session\.jsonl:4: Malformed JSON \(record omitted\)/);
	assert.equal(warn.mock.callCount(), 2);
	assert.match(
		String(warn.mock.calls[0]?.arguments[0]),
		/session\.jsonl:2: .*\(3 records\)$/,
	);
});

test("Claude Code renders goal changes and agent permission notices while skipping subagent file changes", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-events-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const warn = t.mock.method(console, "warn", () => {});
	const goal = (met: boolean, condition: string, reason?: string) => ({
		type: "attachment",
		attachment: { type: "goal_status", met, condition, reason },
	});
	const file = join(dir, "session.jsonl");
	writeFileSync(
		file,
		[
			{ type: "user", message: { content: "Hello" } },
			{ type: "call-started", toolUseId: "call-1", name: "Bash", input: {} },
			goal(false, "Ship it\nwith tests"),
			goal(false, "Ship it\nwith tests", "Not yet"),
			goal(true, "Ship it\nwith tests", "Tests pass"),
			goal(false, "Next goal"),
			{
				type: "attachment",
				attachment: { type: "auto_mode_rules", text: "Synthetic rules" },
			},
			{
				type: "attachment",
				attachment: {
					type: "agent_ask_notice",
					lines: ["Agent one is waiting.", "Tell the user."],
					open: ["call-2"],
				},
			},
			{
				type: "system",
				subtype: "subagent_file_changes",
				content: "Subagent changed a file",
				bashEditDiff: { changedFiles: ["subagent-edit.ts"] },
			},
		]
			.map((line) => JSON.stringify(line))
			.join("\n"),
	);
	const markdown = claudeCode.renderMarkdownFromPath(file);
	assert.equal(warn.mock.callCount(), 0);
	assert.equal(markdown.split("**Goal set:**").length - 1, 2);
	assert.match(markdown, /> \*\*Goal set:\*\* Ship it\n> with tests/);
	assert.match(markdown, /> \*\*Goal met:\*\* Tests pass/);
	assert.doesNotMatch(markdown, /Not yet|Synthetic rules/);
	assert.match(
		markdown,
		/> \*\*Agent permission:\*\* Agent one is waiting\.\n> Tell the user\./,
	);
	assert.doesNotMatch(
		markdown,
		/Subagent file changes|Subagent changed a file|subagent-edit\.ts/,
	);
});

test("Claude Code CLI skips availability and reminder notices and keeps consequential stop hooks", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-claude-notices-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "session.jsonl");
	const skippedAttachments = [
		{ type: "deferred_tools_delta", addedNames: ["ExampleTool"] },
		{ type: "deferred_tools_record", entries: [{}] },
		{ type: "mcp_instructions_delta", addedNames: ["ExampleServer"] },
		{ type: "skill_listing", skillCount: 2, isInitial: true },
		{ type: "skill_listing", skillCount: 3, isInitial: false },
		{ type: "task_reminder", itemCount: 1 },
		{ type: "date_change", newDate: "2026-12-25" },
	];
	const stopHooks = [
		{ hookCount: 4, hasOutput: true },
		{ hookCount: 1, hookErrors: ["Hook failed"] },
		{ hookCount: 2, preventedContinuation: true },
	];
	writeFileSync(
		file,
		[
			{ type: "user", message: { content: "Check the example" } },
			...skippedAttachments.map((attachment) => ({
				type: "attachment",
				attachment: { ...attachment, content: "Hidden notice" },
			})),
			{
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "call-1",
							name: "Bash",
							input: { command: "echo example" },
						},
					],
				},
			},
			{
				type: "attachment",
				attachment: {
					type: "invoked_skills",
					skills: [{ name: "example-skill" }],
				},
			},
			...stopHooks.map((hook) => ({
				type: "system",
				subtype: "stop_hook_summary",
				...hook,
			})),
		]
			.map((line) => JSON.stringify(line))
			.join("\n"),
	);
	const result = spawnSync(
		process.execPath,
		["--import", "tsx", "src/bin/chat-dl.ts", "url2md", file],
		{ cwd: join(__dirname, ".."), encoding: "utf8" },
	);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stderr, /session\.jsonl/);
	assert.doesNotMatch(
		result.stdout,
		/Hidden notice|Tool availability updated|Deferred tools listed|MCP instructions updated|Initial skills loaded|Skills updated|Task reminder|Date changed|4 hooks ran|Conversion warning/,
	);
	assert.match(result.stdout, /echo example/);
	assert.match(result.stdout, /Skill invoked:.*example-skill/);
	assert.equal(result.stdout.split("**Stop hooks:**").length - 1, 2);
	assert.match(result.stdout, /Stop hooks:.*1 error/);
	assert.match(result.stdout, /Stop hooks:.*continuation prevented/);
});

test("Codex skips raw response events", () => {
	assert.doesNotThrow(() =>
		v.parse(codexCliLineSchema, {
			type: "event_msg",
			payload: { type: "raw_response_completed", token_usage: {} },
		}),
	);
});

test("JSONL conversion fails when damaged input has no recoverable conversation", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-jsonl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "empty.jsonl");
	writeFileSync(file, '{"type":"future_metadata"}\n{broken');
	assert.throws(
		() => claudeCode.renderMarkdownFromPath(file),
		/No usable conversation/,
	);
});

test("dir2md succeeds with warnings for an unknown record", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"src/bin/chat-dl.ts",
			"dir2md",
			join(fixtures, "recovery"),
			"--output",
			dir,
		],
		{ cwd: join(__dirname, ".."), encoding: "utf8" },
	);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /future_metadata/);
	const markdown = readFileSync(join(dir, "session.md"), "utf8");
	assert.match(markdown, /Conversion warning/);
	assert.match(markdown, /Before the unknown record/);
	assert.match(markdown, /After the unknown record/);
});

test("Claude conversion reports invalid subagent records and strict mode rejects them", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-child-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.mock.method(console, "warn", () => {});
	const root = join(dir, "root.jsonl");
	const childDir = join(dir, "root", "subagents");
	mkdirSync(childDir, { recursive: true });
	writeFileSync(
		root,
		JSON.stringify({ type: "user", message: { content: "Hello" } }),
	);
	writeFileSync(
		join(childDir, "agent-one.jsonl"),
		JSON.stringify({ type: "future_record" }),
	);
	assert.match(claudeCode.renderMarkdownFromPath(root), /agent-one\.jsonl:1/);
	assert.throws(
		() => claudeCode.renderMarkdownFromPath(root, true),
		/future_record/,
	);
});

test("Claude Code prices Sonnet 5.5 independently from Sonnet 5", () => {
	const markdown = claudeCode.renderMarkdownFromJson([
		{
			type: "assistant",
			message: {
				id: "sonnet-5-5-response",
				model: "claude-sonnet-5-5",
				content: [{ type: "text", text: "Done." }],
				usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 },
			},
		},
	]);

	assert.match(markdown, /Estimated cost:\*\* \$12\.00 \(claude-sonnet-5\.5\)/);
});

test("Codex prices GPT-6.1 Sol cache reads and writes", () => {
	const markdown = codex.renderMarkdownFromJson([
		{ type: "turn_context", payload: { model: "gpt-6.1-sol" } },
		{
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 250_000,
						cached_input_tokens: 50_000,
						cache_write_tokens: 50_000,
						output_tokens: 100_000,
					},
				},
			},
		},
	]);

	assert.match(markdown, /Estimated cost:\*\* \$1\.43 \(gpt-6\.1-sol\)/);
});

test("ChatGPT citations preserve shared reference and backlink relationships", () => {
	const markdown = renderMarkdownFromJson({
		provider: "chatgpt",
		json: JSON.parse(read("chatgpt-citations.json")),
	});
	const anchors = [...markdown.matchAll(/<a name="([^"]+)"><\/a>/g)].map(
		(match) => match[1],
	);
	const links = [...markdown.matchAll(/\]\(#([^)]+)\)/g)].map(
		(match) => match[1],
	);
	assert.equal(anchors.length, 3);
	assert.equal(new Set(anchors).size, 3);
	assert.equal(links.length, 4);
	for (const link of links)
		assert.ok(anchors.includes(link), `Missing anchor ${link}`);
	assert.equal(links[0], links[1], "Repeated source shares one reference");
	assert.match(markdown, /First .*second /);
	assert.match(markdown, /\*\*Example source\*\*: Synthetic evidence\./);
	assert.equal(markdown.split("https://example.com/source").length - 1, 1);
	assert.ok(!markdown.includes("[a]") && !markdown.includes("[b]"));
});

test("Codex identifies fixture child relationships", () => {
	assert.equal(
		codex.isSubagentSessionPath(
			join(fixtures, "codex-cli/sessions/root.jsonl"),
		),
		false,
	);
	assert.equal(
		codex.isSubagentSessionPath(
			join(fixtures, "codex-cli/sessions/child.jsonl"),
		),
		true,
	);
});

test("OpenCode: reads v2 session tables and falls back to v1", () => {
	const directory = mkdtempSync(join(tmpdir(), "chat-dl-test-"));
	const path = join(directory, "opencode.db");
	const database = new DatabaseSync(path);
	try {
		database.exec(read("opencode.sql"));
		database.exec(`
			CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, slug TEXT NOT NULL,
				directory TEXT NOT NULL, title TEXT, version TEXT, model TEXT, agent TEXT, cost REAL DEFAULT 0,
				tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, tokens_reasoning INTEGER DEFAULT 0,
				tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0,
				time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
			CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
				time_created INTEGER, time_updated INTEGER, data TEXT);
			CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
				time_created INTEGER, time_updated INTEGER, data TEXT);
			INSERT INTO session_v2 (id, slug, directory, title, version, model, time_created, time_updated)
				VALUES ('v2', 'brave-nebula', '/repo', NULL, '2', '{"id":"m1","providerID":"p1"}', 9000000000000, 9000000000000);
			INSERT INTO session_message VALUES
				('u1', 'v2', 'user', 1, 1, 1, '{"text":"scan the repo"}'),
				('s1', 'v2', 'system', 2, 2, 2, '{"text":"instructions"}'),
				('a1', 'v2', 'assistant', 3, 3, 3, '{"model":{"id":"m1","providerID":"p1"},"content":[]}'),
				('a2', 'v2', 'assistant', 4, 4, 4, '{"model":{"id":"m1","providerID":"p1"},"error":{"message":"aborted"},"content":[{"type":"text","text":"inline content"}]}');
			INSERT INTO session_part VALUES
				('a1', 'v2', 0, 'tool', 'c1', 3, 3, '{"type":"tool","name":"shell","state":{"status":"completed","input":{"command":"ls"},"content":[{"type":"text","text":"README.md"}]}}'),
				('a1', 'v2', 1, 'text', NULL, 3, 3, '{"type":"text","text":"Found the README."}');
		`);
		const sessions = opencode.listSessionsFromPath(path);
		assert.deepEqual(
			sessions.map(({ id, title }) => ({ id, title })),
			[
				{ id: "v2", title: "brave-nebula" },
				{ id: "child", title: sessions[1]?.title },
				{ id: "root", title: sessions[2]?.title },
			],
		);
		const markdown = opencode.renderMarkdownFromPath(path, "v2");
		assert.match(markdown, /^# brave-nebula/);
		assert.match(markdown, /## Human\n\nscan the repo/);
		assert.doesNotMatch(markdown, /instructions/);
		assert.match(markdown, /## OpenCode \(p1\/m1\)/);
		assert.match(
			markdown,
			/Tool: shell \(completed\)[\s\S]*"command": "ls"[\s\S]*README\.md/,
		);
		assert.match(markdown, /Found the README\./);
		assert.match(markdown, /inline content/);
		assert.match(markdown, /> Error: aborted/);
		golden("opencode", opencode.renderMarkdownFromPath(path, "root"));
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("OpenCode: parses SQLite rows, renders Markdown and rejects invalid rows", () => {
	const directory = mkdtempSync(join(tmpdir(), "chat-dl-test-"));
	const path = join(directory, "opencode.db");
	const database = new DatabaseSync(path);
	try {
		database.exec(read("opencode.sql"));
		const sessions = opencode.listSessionsFromPath(path);
		assert.deepEqual(
			sessions.map(({ id, parentId }) => ({ id, parentId })),
			[
				{ id: "child", parentId: "root" },
				{ id: "root", parentId: null },
			],
		);
		golden("opencode", opencode.renderMarkdownFromPath(path, "root"));
		assert.throws(
			() => opencode.readSessionFromPath(path, "missing"),
			/session not found/,
		);
		database.exec("UPDATE message SET data = 'broken' WHERE id = 'assistant'");
		assert.throws(
			() => opencode.readSessionFromPath(path, "root"),
			/Invalid message.data/,
		);
		database.exec(
			`UPDATE message SET data = '{"role":"invalid"}' WHERE id = 'assistant'`,
		);
		assert.throws(
			() => opencode.readSessionFromPath(path, "root"),
			/Unsupported OpenCode message role/,
		);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("skip tool outputs keeps calls and conversation across Markdown commands", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-skip-output-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cli = (...args: string[]) => {
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", "src/bin/chat-dl.ts", ...args],
			{
				cwd: join(__dirname, ".."),
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const marker = "unique-result-marker";
	const scenarios = [
		{
			provider: "claude-code",
			json: [
				{ type: "user", message: { content: "hello" } },
				{
					type: "assistant",
					message: {
						content: [
							{
								type: "tool_use",
								id: "id",
								name: "Bash",
								input: { command: "echo test" },
							},
						],
					},
				},
				{
					type: "user",
					message: {
						content: [
							{ type: "tool_result", tool_use_id: "id", content: marker },
						],
					},
				},
			],
		},
		{
			provider: "codex-cli",
			json: [
				{
					type: "response_item",
					payload: { type: "message", role: "user", content: "hello" },
				},
				{
					type: "response_item",
					payload: {
						type: "function_call",
						name: "test",
						arguments: "{}",
						call_id: "id",
					},
				},
				{
					type: "response_item",
					payload: {
						type: "function_call_output",
						call_id: "id",
						output: marker,
					},
				},
			],
		},
		{
			provider: "kiro",
			json: [
				{ payload: { type: "user", content: "hello" } },
				{
					payload: {
						type: "tool_call",
						toolCallId: "id",
						toolName: "test",
						args: {},
					},
				},
				{
					payload: {
						type: "tool_result",
						toolCallId: "id",
						content: marker,
						success: false,
					},
				},
			],
		},
		{
			provider: "claude",
			json: {
				chat_messages: [
					{
						sender: "assistant",
						content: [
							{ type: "tool_use", name: "test", input: "call-marker" },
							{
								type: "tool_result",
								name: "test",
								content: [{ text: marker }],
							},
						],
					},
				],
			},
		},
		{
			provider: "chatgpt",
			json: [
				{
					id: "user",
					author: { role: "user" },
					content: { content_type: "text", parts: ["hello"] },
					metadata: {},
				},
				{
					id: "tool",
					author: { role: "tool", name: "test" },
					content: { content_type: "execution_output", text: marker },
					metadata: {},
				},
				{
					id: "tool-text",
					author: { role: "tool", name: "test" },
					content: { content_type: "text", parts: [marker] },
					metadata: {},
				},
			],
		},
	];
	for (const scenario of scenarios) {
		const file = join(dir, `${scenario.provider}.json`);
		writeFileSync(file, JSON.stringify(scenario));
		assert.match(
			cli("json2md", "--input", file, "--no-redact"),
			new RegExp(marker),
			scenario.provider,
		);
		const skipped = cli(
			"json2md",
			"--input",
			file,
			"--skip-tool-outputs",
			"--no-redact",
		);
		assert.doesNotMatch(skipped, new RegExp(marker), scenario.provider);
		assert.match(skipped, /hello|call-marker/, scenario.provider);
	}
	for (const provider of ["gemini", "grok"]) {
		const file = join(dir, `${provider}.json`);
		writeFileSync(
			file,
			JSON.stringify({ provider, json: JSON.parse(read(`${provider}.json`)) }),
		);
		assert.equal(
			cli("json2md", "--input", file, "--no-redact"),
			cli("json2md", "--input", file, "--no-redact", "--skip-tool-outputs"),
		);
	}
	const local = join(fixtures, "codex-cli/sessions/root.jsonl");
	assert.match(cli(local, "--no-redact"), /Example:/);
	assert.doesNotMatch(
		cli(local, "--skip-tool-outputs", "--no-redact"),
		/Example:/,
	);
	const output = join(dir, "output");
	cli(
		"dir2md",
		join(fixtures, "codex-cli/sessions"),
		"--output",
		output,
		"--skip-tool-outputs",
	);
	assert.doesNotMatch(
		readFileSync(join(output, "root.md"), "utf8"),
		/Example:/,
	);
	const dbPath = join(dir, "opencode.db");
	const db = new DatabaseSync(dbPath);
	db.exec(read("opencode.sql"));
	db.close();
	const opencodeArgs = [
		"opencode2md",
		"root",
		"--database",
		dbPath,
		"--no-redact",
	];
	assert.match(cli(...opencodeArgs), /Example:/);
	const skipped = cli(...opencodeArgs, "--skip-tool-outputs");
	assert.doesNotMatch(skipped, /Example:/);
	assert.match(skipped, /example\.md/);
	const bulk = join(dir, "opencode-output");
	cli(
		"opencode2md",
		"--database",
		dbPath,
		"--output",
		bulk,
		"--skip-tool-outputs",
	);
	assert.doesNotMatch(
		readFileSync(
			join(bulk, "synthetic-project", "1970-01-01", "root.md"),
			"utf8",
		),
		/Example:/,
	);
});

test("script tool inputs render as readable code without losing arguments", () => {
	const script = `const result = await tools.exec_command({cmd: "echo hi"});\ntext(result.output);`;
	const command = `python3 - <<'PY'\nprint("hello")\nPY`;
	const longCommand = `python3 - <<'PY'\n${Array.from({ length: 13 }, (_, i) => `print(${i})`).join("\n")}\nPY`;
	const codexJson = [
		{
			type: "response_item",
			payload: {
				type: "custom_tool_call",
				name: "exec",
				call_id: "a",
				input: script,
			},
		},
		{
			type: "response_item",
			payload: {
				type: "function_call",
				name: "exec_command",
				call_id: "b",
				arguments: JSON.stringify({ cmd: command, workdir: "/tmp" }),
			},
		},
		{
			type: "response_item",
			payload: {
				type: "function_call",
				name: "exec_command",
				call_id: "c",
				arguments: '{"cmd": 42}',
			},
		},
	];
	const codexMarkdown = renderMarkdownFromJson({
		provider: "codex-cli",
		json: codexJson,
	});
	assert.ok(codexMarkdown.includes("```bash\necho hi\n```"));
	assert.ok(!codexMarkdown.includes(script));
	assert.ok(codexMarkdown.includes(`\`\`\`bash\n${command}\n\`\`\``));
	assert.match(codexMarkdown, /"workdir": "\/tmp"/);
	assert.match(codexMarkdown, /"cmd": 42/);
	const claudeMarkdown = renderMarkdownFromJson({
		provider: "claude-code",
		json: [
			{
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "a",
							name: "Bash",
							input: { command: longCommand, description: "Run script" },
						},
					],
				},
			},
		],
	});
	assert.ok(
		claudeMarkdown.includes(
			`<details><summary>Tool input</summary>\n\n\`\`\`bash\n${longCommand}\n\`\`\`\n\n</details>`,
		),
	);
});

test("Codex scripts show literal shell commands and retain unextractable code", () => {
	const command = "python3 - <<'PY'\nprint('hello')\nPY";
	const script = `const r = await tools.exec_command({cmd: ${JSON.stringify(command)}, workdir: "/repo"}); text(r.output);`;
	const dynamic = "await tools.exec_command({cmd: getCommand()});";
	const mixed = `await tools.exec_command({cmd: "echo hello"}); await tools.web__run({});`;
	const markdown = renderMarkdownFromJson({
		provider: "codex-cli",
		json: [
			{
				type: "response_item",
				payload: {
					type: "custom_tool_call",
					name: "exec",
					call_id: "a",
					input: script,
				},
			},
			{
				type: "response_item",
				payload: {
					type: "custom_tool_call",
					name: "exec",
					call_id: "b",
					input: dynamic,
				},
			},
			{
				type: "response_item",
				payload: {
					type: "custom_tool_call",
					name: "exec",
					call_id: "c",
					input: mixed,
				},
			},
		],
	});
	assert.ok(
		markdown.includes(
			`**Shell commands in script:**\n\n\`\`\`bash\n${command}\n\`\`\``,
		),
	);
	assert.ok(!markdown.includes(script));
	assert.ok(markdown.includes(`\`\`\`javascript\n${dynamic}\n\`\`\``));
	assert.ok(markdown.includes(mixed));
	assert.equal(markdown.split("**Shell commands in script:**").length - 1, 1);
});
