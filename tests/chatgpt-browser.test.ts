import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import puppeteer from "puppeteer";
import { renderMarkdownFromJson } from "../src/providers/chatgpt";
import { downloadFromUrl } from "../src/providers/chatgpt/browser";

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
			source: { markdown: "A **synthetic** answer" },
		},
		{
			id: "a2",
			role: "assistant",
			content: "Answer with an empty source",
			source: { markdown: "" },
		},
		{
			id: "a3",
			role: "assistant",
			content: "Answer with a blank source",
			source: { markdown: " \n " },
		},
		{
			id: "a4",
			role: "assistant",
			content: "",
			publicGeneratedImages: [{ id: "synthetic-image" }],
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
	await t.test("keeps the image-only assistant turn", () => {
		assert.match(
			output,
			/# assistant\n\[Image omitted; see the original ChatGPT share\.\]/,
		);
	});
});
