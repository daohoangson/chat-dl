import readline from "node:readline";
import zlib from "node:zlib";
import { minify } from "@putout/minify";
import { newBrowserPage } from "../../common";

async function compressString(str: string) {
	const stream = new Blob([str])
		.stream()
		// use CompressionStream for client-side compression
		.pipeThrough(new CompressionStream("gzip"));
	const buffer = await new Response(stream).arrayBuffer();
	return btoa(String.fromCharCode(...new Uint8Array(buffer)));
}

function decompressString(str: string) {
	const decoded = Buffer.from(str, "base64");
	// use zlib for server-side decompression
	const decompressed = zlib.gunzipSync(decoded);
	return decompressed.toString("utf8");
}

// The share route loads the conversation through React Router, which leaves the
// decoded payload on the client. Reading it keeps the original markdown, which
// the rendered DOM no longer has, and returns every message: the DOM only holds
// the handful of turns currently mounted.
function extractChatGPT() {
	// biome-ignore lint/suspicious/noExplicitAny: router context any
	const context = (window as any).__reactRouterContext;
	const loaderData = context?.state?.loaderData ?? {};

	let allMessages: unknown[] = [];
	// the route key embeds the share path, so look for the payload instead
	for (const route of Object.values(loaderData)) {
		// biome-ignore lint/suspicious/noExplicitAny: loader data any
		const conversation = (route as any)?.serverResponse?.data
			?.linear_conversation;
		if (!Array.isArray(conversation)) continue;

		// success 🎉
		allMessages = conversation
			// biome-ignore lint/suspicious/noExplicitAny: node any
			.map((node: any) => node?.message)
			.filter((message: unknown) => typeof message === "object");
		break;
	}

	// The public mobile-web shell provides the visible transcript as JSON.
	// Prefer source Markdown over HTML; the payload does not include the legacy
	// router's internal tool messages or model metadata.
	if (allMessages.length === 0) {
		const bootstrap = document.getElementById("__WEB_MOBILE_DATA__");
		try {
			const parsed = JSON.parse(bootstrap?.textContent ?? "null");
			const messages = parsed?.conversation?.messages;
			if (Array.isArray(messages)) {
				for (const message of messages) {
					const { id, role, content, source, publicGeneratedImages } =
						message ?? {};
					const sourceMarkdown = source?.markdown;
					let text =
						role === "assistant" &&
						typeof sourceMarkdown === "string" &&
						sourceMarkdown.trim()
							? sourceMarkdown
							: content;
					if (
						role === "assistant" &&
						(text == null || (typeof text === "string" && !text.trim())) &&
						Array.isArray(publicGeneratedImages) &&
						publicGeneratedImages.length > 0
					) {
						text = "[Image omitted; see the original ChatGPT share.]";
					}
					if (
						typeof id !== "string" ||
						(role !== "user" && role !== "assistant") ||
						typeof text !== "string"
					) {
						allMessages = [];
						break;
					}
					allMessages.push({
						id,
						author: role === "assistant" ? { role, metadata: {} } : { role },
						content: { content_type: "text", parts: [text] },
						metadata: {},
					});
				}
			}
		} catch {
			// A missing or malformed bootstrap is not a successful empty export.
		}
	}

	// The enterprise fallback rewrites this line; keep it the last statement.
	return allMessages.length > 0 ? allMessages : null;
}

function waitForHuman(url: string): Promise<unknown[] | undefined> {
	return new Promise((resolve) => {
		if (!url.includes("://chatgpt.com/share/e/")) {
			// settle, or the caller waits on a promise nobody will ever resolve
			resolve(undefined);
			return;
		}

		let script = extractChatGPT.toString();
		script = script.replace(/^function[^{]+{/, `(() => {${compressString}`);
		script += ")();";
		script = script.replace(
			"return allMessages.length > 0 ? allMessages : null",
			// compress the output to reduce manual transport friction
			"compressString(JSON.stringify(allMessages)).then(console.log)",
		);

		if (script.indexOf("__name") > -1) {
			// https://github.com/evanw/esbuild/issues/2605
			script = `__name = (fn) => fn;${script}`;
		}

		script = minify(script);

		console.error(
			[
				"Looks like you are trying with an enterprise shared link. ",
				"This is not allowed, see https://help.openai.com/en/articles/8474715-chatgpt-enterprise-shared-links-faq#h_775721c4ce.\n\n",
				"There are two ways to workaround this:\n\n",
				"1. Run Chrome in debug mode and connect using `PUPPETEER_BROWSER_WS_ENDPOINT` env var.\n",
				`2. Open ${url} and execute the following code in the browser console:\n`,
				"\n",
				script,
				"\n",
			].join(""),
		);

		const rl = readline.createInterface({
			input: process.stdin,
			output: process.stderr,
		});

		rl.question("\nThen paste the output here: ", (answer) => {
			try {
				// taking a leap of faith...
				resolve(JSON.parse(decompressString(answer)));
			} catch {
				resolve(undefined);
			} finally {
				rl.close();
			}
		});
	});
}

export async function downloadFromUrl(url: string): Promise<unknown[]> {
	try {
		return await newBrowserPage(async (page) => {
			// the share page keeps retrying API calls it is not allowed to make, so
			// waiting for network idle times out: wait for the payload itself
			await page.goto(url, { waitUntil: "domcontentloaded" });

			// https://github.com/evanw/esbuild/issues/2605
			await page.evaluate("window.__name = (fn) => fn");
			const result = await page.waitForFunction(extractChatGPT, {
				timeout: 30_000,
			});
			try {
				const messages = await result.jsonValue();
				if (!messages) throw new Error("ChatGPT share has no conversation");
				return messages;
			} finally {
				await result.dispose();
			}
		});
	} catch (e) {
		const intervention = await waitForHuman(url);
		if (Array.isArray(intervention)) {
			return intervention;
		}

		throw e;
	}
}
