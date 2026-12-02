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
import { dirname, join } from "node:path";
import { test } from "node:test";

function writeSession(path: string, records: object[]): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		`${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
	);
}

function codexMessage(id: string, role: string, content: string) {
	return {
		type: "response_item",
		payload: { type: "message", id, role, content },
	};
}

function claudeMessage(
	sessionId: string,
	uuid: string,
	parentUuid: string | null,
	type: string,
	content: string,
) {
	return {
		type,
		sessionId,
		uuid,
		parentUuid,
		message: {
			content:
				type === "assistant" ? [{ type: "text", text: content }] : content,
		},
	};
}

test("dir2md links Codex and Claude Code forks to the exported parent anchor", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "chat-dl-forks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const input = join(dir, "input");
	const output = join(dir, "out");
	const inherited = "Inherited context";
	const sharedCodex = [
		codexMessage("a", "user", inherited),
		codexMessage("b", "assistant", "Shared reply"),
	];
	writeSession(join(input, "source (one)#", "codex.md.jsonl"), [
		{ type: "session_meta", payload: { id: "codex-parent" } },
		{
			type: "event_msg",
			payload: { type: "task_started", turn_id: "shared-turn" },
		},
		...sharedCodex,
		{
			type: "event_msg",
			payload: { type: "task_started", turn_id: "unshared-turn" },
		},
		codexMessage("later", "user", "Continued in the parent"),
	]);
	writeSession(join(input, "forks", "codex-branch.jsonl"), [
		{
			type: "session_meta",
			payload: {
				id: "codex-fork",
				forked_from_id: "codex-parent",
				parent_thread_id: "codex-parent",
			},
		},
		...sharedCodex,
		codexMessage("c", "user", "Codex fork prompt"),
	]);
	const parentId = "11111111-1111-4111-8111-111111111111";
	const forkId = "22222222-2222-4222-8222-222222222222";
	const firstId = "33333333-3333-4333-8333-333333333333";
	const lastId = "44444444-4444-4444-8444-444444444444";
	const sharedClaude = [
		claudeMessage(parentId, firstId, null, "user", inherited),
		claudeMessage(parentId, lastId, firstId, "assistant", "Shared reply"),
	];
	writeSession(join(input, "sources", `${parentId}.jsonl`), sharedClaude);
	writeSession(join(input, "forks", `${forkId}.jsonl`), [
		...sharedClaude,
		claudeMessage(
			forkId,
			"55555555-5555-4555-8555-555555555555",
			lastId,
			"user",
			"Claude fork prompt",
		),
	]);
	const run = (destination: string, ...args: string[]) =>
		spawnSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"src/bin/chat-dl.ts",
				"dir2md",
				input,
				"--output",
				destination,
				...args,
			],
			{ encoding: "utf8" },
		);
	const result = run(output);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Processed: 4, Skipped: 0, Errored: 0/);
	const codexFork = readFileSync(
		join(output, "forks", "codex-branch.md"),
		"utf8",
	);
	const claudeFork = readFileSync(
		join(output, "forks", `${forkId}.md`),
		"utf8",
	);
	assert.ok(
		codexFork.includes("../source%20%28one%29%23/codex.md.md#turn-shared-turn"),
	);
	assert.ok(claudeFork.includes(`../sources/${parentId}.md#message-${lastId}`));
	const codexParentPath = join("source (one)#", "codex.md.md");
	const codexParent = readFileSync(join(output, codexParentPath), "utf8");
	assert.deepEqual(codexParent.match(/<a id="turn-[^"]+"><\/a>/g), [
		'<a id="turn-shared-turn"></a>',
	]);
	assert.doesNotMatch(claudeFork, /<a id="message-/);
	assert.deepEqual(
		readFileSync(join(output, "sources", `${parentId}.md`), "utf8").match(
			/<a id="message-[^"]+"><\/a>/g,
		),
		[`<a id="message-${lastId}"></a>`],
	);
	for (const [markdown, prompt] of [
		[codexFork, "Codex fork prompt"],
		[claudeFork, "Claude fork prompt"],
	] as const) {
		assert.ok(markdown.includes(prompt));
		assert.ok(!markdown.includes(inherited));
	}
	const forksOnly = join(dir, "forks-only");
	const filtered = run(forksOnly, "--match", "forks/");
	assert.equal(filtered.status, 0, filtered.stderr);
	assert.match(
		readFileSync(join(forksOnly, "forks", "codex-branch.md"), "utf8"),
		/\*\*Forked from\*\* `codex-parent`/,
	);
	assert.ok(
		readFileSync(join(forksOnly, "forks", `${forkId}.md`), "utf8").includes(
			`**Forked from** \`${parentId}\``,
		),
	);

	const withExistingParents = run(output, "--match", "forks/");
	assert.equal(withExistingParents.status, 0, withExistingParents.stderr);
	assert.equal(
		readFileSync(join(output, "forks", "codex-branch.md"), "utf8"),
		codexFork,
	);
	assert.equal(
		readFileSync(join(output, "forks", `${forkId}.md`), "utf8"),
		claudeFork,
	);

	const parentFirst = join(dir, "parent-first");
	const onlyParent = run(parentFirst, "--match", parentId);
	assert.equal(onlyParent.status, 0, onlyParent.stderr);
	assert.doesNotMatch(
		readFileSync(join(parentFirst, "sources", `${parentId}.md`), "utf8"),
		/<a id="message-/,
	);
	const forkLater = run(parentFirst, "--match", forkId);
	assert.equal(forkLater.status, 0, forkLater.stderr);
	assert.ok(
		readFileSync(join(parentFirst, "forks", `${forkId}.md`), "utf8").includes(
			`../sources/${parentId}.md)`,
		),
	);

	const failedParent = join(dir, "failed-parent");
	mkdirSync(join(failedParent, "sources", `${parentId}.md`), {
		recursive: true,
	});
	const failed = run(failedParent);
	assert.equal(failed.status, 1, failed.stderr);
	assert.match(failed.stdout, /Processed: 3, Skipped: 0, Errored: 1/);
	assert.ok(
		readFileSync(join(failedParent, "forks", `${forkId}.md`), "utf8").includes(
			`**Forked from** \`${parentId}\``,
		),
	);

	const codexOnly = join(dir, "codex-only");
	const withoutFork = run(codexOnly, "--match", "codex.md.jsonl");
	assert.equal(withoutFork.status, 0, withoutFork.stderr);
	assert.doesNotMatch(
		readFileSync(join(codexOnly, codexParentPath), "utf8"),
		/<a id="turn-/,
	);
	writeSession(join(input, "source (one)#", "worker.jsonl"), [
		{
			type: "session_meta",
			payload: {
				id: "codex-worker",
				agent_role: "worker",
				forked_from_id: "codex-parent",
				parent_thread_id: "codex-parent",
			},
		},
		...sharedCodex,
		codexMessage("worker-prompt", "user", "Inline fork prompt"),
	]);
	const withInlineFork = run(codexOnly, "--match", "codex.md.jsonl");
	assert.equal(withInlineFork.status, 0, withInlineFork.stderr);
	const inline = readFileSync(join(codexOnly, codexParentPath), "utf8");
	assert.match(inline, /\]\(#turn-shared-turn\)/);
	assert.deepEqual(inline.match(/<a id="turn-[^"]+"><\/a>/g), [
		'<a id="turn-shared-turn"></a>',
	]);
});
