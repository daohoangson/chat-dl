import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import puppeteer from "puppeteer";
import { renderMarkdownFromJson } from "../src/providers/chatgpt";
import { downloadFromUrl } from "../src/providers/chatgpt/browser";
import { normalizePublicShare } from "../src/providers/chatgpt/public-share";

test("ChatGPT downloads legacy router messages and public transcript Markdown", async (t) => {
	const browser = await puppeteer.launch({
		headless: true,
		// Like the Grok fixture, this test only loads synthetic localhost HTML.
		...(process.env["CI"]
			? { args: ["--no-sandbox", "--disable-setuid-sandbox"] }
			: {}),
	});
	const key = "PUPPETEER_BROWSER_WS_ENDPOINT";
	const previous = process.env[key];
	process.env[key] = browser.wsEndpoint();
	t.after(async () => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
		await browser.close();
	});
	const legacy = {
		id: "u1",
		author: { role: "user" },
		content: { content_type: "text", parts: ["A synthetic question"] },
		metadata: {},
	};
	const messages = [
		{ id: "u1", role: "user", content: "A synthetic question" },
		{
			id: "a1",
			role: "assistant",
			content: "not the source",
			source: {
				markdown: "A **synthetic** answer",
				references: [
					{ data: { safe_urls: ["https://example.invalid/preferred"] } },
				],
			},
		},
		{
			id: "a2",
			role: "assistant",
			content: "Answer with an empty source",
			source: {
				markdown: "",
				references: [
					{
						type: "hidden",
						data: { safe_urls: ["https://example.invalid/citation"] },
					},
				],
			},
		},
		{
			id: "a3",
			role: "assistant",
			content: "Answer with a blank source",
			source: {
				markdown: " \n ",
				references: [
					null,
					{ approvedUrls: ["https://example.invalid/allowlisted-only"] },
					{ data: { safe_urls: ["javascript:void(0)"] } },
				],
			},
			approvedUrls: ["https://example.invalid/allowlisted-only"],
		},
		{
			id: "a4",
			role: "assistant",
			content: "",
			publicGeneratedImages: [{ key: "synthetic-image" }],
		},
		{
			id: "u2",
			role: "user",
			content: "Find the way out of this maze",
			sharedImages: [{ fileId: "synthetic-upload" }],
		},
		{
			id: "a5",
			role: "assistant",
			content: "Here is the maze solution",
			publicPythonFiles: [{ fileId: "synthetic-file" }],
		},
	];
	const server = createServer((request, response) => {
		response.setHeader("Content-Type", "text/html");
		const data = JSON.stringify({ conversation: { messages } });
		if (request.url === "/legacy") {
			const route = {
				serverResponse: {
					data: { linear_conversation: [{ message: legacy }] },
				},
			};
			response.write(
				`<script>window.__reactRouterContext = ${JSON.stringify({ state: { loaderData: { share: route } } })}</script>`,
			);
		}
		response.end(
			`<script id="__WEB_MOBILE_DATA__" type="application/json">${data}</script>`,
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const base = `http://127.0.0.1:${address.port}`;
	assert.deepEqual(await downloadFromUrl(`${base}/legacy`), [legacy]);
	const output = renderMarkdownFromJson(
		await downloadFromUrl(`${base}/modern`),
	);
	assert.match(output, /# user\s+A synthetic question/);
	assert.match(output, /A \*\*synthetic\*\* answer/);
	assert.doesNotMatch(output, /not the source/);
	await t.test(
		"falls back to visible text for empty or blank source Markdown",
		() => {
			assert.match(output, /# assistant\nAnswer with an empty source/);
			assert.match(output, /# assistant\nAnswer with a blank source/);
		},
	);
	await t.test("marks only plain-text turns with omitted source links", () => {
		const marker = "[Source links omitted; see the original ChatGPT share.]";
		assert.ok(output.includes(`Answer with an empty source\n\n${marker}`));
		assert.equal(output.split(marker).length - 1, 1);
		assert.doesNotMatch(output, /example\.invalid|javascript:/);
	});
	await t.test("keeps the image-only assistant turn", () => {
		assert.match(
			output,
			/# assistant\n\[Attachments omitted; see the original ChatGPT share\.\]/,
		);
	});
	await t.test("keeps text and attachment references for both roles", () => {
		assert.match(
			output,
			/# user\nFind the way out of this maze\n\n\[Attachments omitted/,
		);
		assert.match(
			output,
			/# assistant\nHere is the maze solution\n\n\[Attachments omitted/,
		);
	});
});

test("ChatGPT public attachment links use the original share, not payload URLs", () => {
	const share = "https://chatgpt.com/share/synthetic";
	const messages = [
		{
			id: "u1",
			role: "user",
			content: "Maze question",
			sharedImages: [
				{ fileId: "upload", url: "https://example.invalid/upload" },
			],
		},
		{
			id: "a1",
			role: "assistant",
			content: "Maze answer",
			publicPythonFiles: [{ fileId: "file", target: "sandbox:/maze" }],
			publicGeneratedImages: [{ key: "generated-image" }],
		},
		{ id: "a2", role: "assistant", content: "Text only", sharedImages: [{}] },
	];
	const output = renderMarkdownFromJson(
		normalizePublicShare(messages, `${share}?unused=1#turn`),
	);
	const marker = `[Attachments omitted; view the original ChatGPT share](${share})`;
	assert.equal(
		output,
		`# user\nMaze question\n\n${marker}\n\n# assistant\nMaze answer\n\n${marker}\n\n# assistant\nText only`,
	);
	assert.throws(
		() =>
			normalizePublicShare(
				[{ id: "broken", role: "assistant", content: "" }],
				share,
			),
		/no text or recognized attachments/,
	);
});

test("ChatGPT combines omitted attachments and source links into one canonical reference", () => {
	const share = "https://chatgpt.com/share/synthetic";
	const output = renderMarkdownFromJson(
		normalizePublicShare(
			[
				{
					id: "a",
					role: "assistant",
					content: "Fallback answer",
					source: {
						references: [
							{ data: { safe_urls: ["https://example.invalid/citation"] } },
						],
					},
					sharedImages: [{ fileId: "upload" }],
				},
			],
			`${share}?tracking=1#turn`,
		),
	);
	assert.equal(
		output,
		`# assistant\nFallback answer\n\n[Attachments and source links omitted; view the original ChatGPT share](${share})`,
	);
});
