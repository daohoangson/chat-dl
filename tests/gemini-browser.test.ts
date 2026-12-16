import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import puppeteer from "puppeteer";
import { downloadFromUrl } from "../src/providers/gemini/browser";

const payload = { conversation: "synthetic Gemini share" };
const envelope = `)]}'\n${JSON.stringify([["wrb.fr", "ujx1Bf", JSON.stringify(payload)]])}\n`;

test("Gemini ignores an aborted RPC and waits for a completed replacement", async (t) => {
	const browser = await puppeteer.launch({
		headless: true,
		args: ["--no-sandbox", "--disable-setuid-sandbox"],
	});
	const key = "PUPPETEER_BROWSER_WS_ENDPOINT";
	const previous = process.env[key];
	process.env[key] = browser.wsEndpoint();
	t.after(async () => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
		await browser.close();
	});
	let replacements = 0;
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname === "/data/batchexecute") {
			if (url.searchParams.get("attempt") === "aborted") {
				res.writeHead(200, { "Content-Type": "text/plain" });
				res.flushHeaders();
				res.write("partial");
			} else {
				replacements++;
				res.end(envelope);
			}
			return;
		}
		res.setHeader("Content-Type", "text/html");
		res.end(`<script>(async () => {
			const path = '/data/batchexecute?rpcids=ujx1Bf';
			const controller = new AbortController();
			const first = await fetch(path + '&attempt=aborted', {method:'POST', signal:controller.signal});
			controller.abort();
			try { await first.text(); } catch {}
			await fetch(path + '&attempt=replacement', {method:'POST'});
		})()</script>`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	assert.deepEqual(
		await downloadFromUrl(`http://127.0.0.1:${address.port}/`),
		payload,
	);
	assert.equal(replacements, 1);
});
