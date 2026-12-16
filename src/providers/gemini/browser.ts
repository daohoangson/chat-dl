import type { HTTPRequest } from "puppeteer";
import {
	newBrowserPage,
	newCdpPage,
	waitForCdpResponseBody,
} from "../../common";

export interface DownloadFromUrlOptions {
	existingChrome?: boolean;
}

// the batchexecute RPC that returns the shared conversation
const rpcId = "ujx1Bf";

const description = "Gemini shared conversation response";

// the RPC is issued ~1.5s after DOMContentLoaded, so a short grace period after
// the page has loaded tells a slow network apart from a renamed RPC
const responseGrace = 20_000;

// the CDP path cannot cheaply observe DOMContentLoaded, so its deadline has to
// cover the page load too
const cdpTimeout = 60_000;

function notFoundError(seconds: number) {
	return new Error(
		`Gemini did not issue the ${rpcId} batchexecute request within ${seconds}s. The share link may be unavailable, or Gemini renamed the RPC that carries the conversation.`,
	);
}

function isConversationUrl(url: string) {
	if (!url.includes("/data/batchexecute")) return false;

	const rpcIds = new URL(url).searchParams.get("rpcids");
	return rpcIds?.split(",").includes(rpcId) === true;
}

/**
 * batchexecute responses are guarded against JSON hijacking and split into
 * length-prefixed chunks, each one an array of `[rpcId, payload]` envelopes
 * whose payload is itself a JSON string.
 */
function parseBatchExecuteBody(body: string): unknown {
	for (const line of body.split("\n")) {
		if (!line.startsWith("[")) continue;

		let chunk: unknown;
		try {
			chunk = JSON.parse(line);
		} catch {
			continue;
		}
		if (!Array.isArray(chunk)) continue;

		for (const envelope of chunk) {
			if (!Array.isArray(envelope)) continue;
			if (envelope[0] !== "wrb.fr" || envelope[1] !== rpcId) continue;

			const payload = envelope[2];
			if (typeof payload !== "string") continue;

			return JSON.parse(payload);
		}
	}

	throw new Error(`No ${rpcId} payload found in the ${description}`);
}

async function downloadFromUrlWithPuppeteer(url: string): Promise<unknown> {
	return await newBrowserPage(async (page) => {
		const matches = (request: HTTPRequest) =>
			request.method() === "POST" && isConversationUrl(request.url());
		const { promise, resolve } = Promise.withResolvers<unknown>();
		let lastFailure: unknown;
		let graceTimeout: NodeJS.Timeout | undefined;
		const onFinished = async (request: HTTPRequest) => {
			if (!matches(request)) return;
			const response = request.response();
			if (!response) return;
			try {
				if (!response.ok()) {
					throw new Error(`Gemini RPC returned HTTP ${response.status()}`);
				}
				resolve(parseBatchExecuteBody(await response.text()));
			} catch (error) {
				lastFailure = error;
			}
		};
		const onFailed = (request: HTTPRequest) => {
			if (!matches(request)) return;
			lastFailure = new Error(request.failure()?.errorText ?? "Request failed");
		};

		// Headers can arrive for a request Gemini later cancels. Wait for a
		// completed request with a valid payload, without missing early responses.
		page.on("requestfinished", onFinished);
		page.on("requestfailed", onFailed);
		try {
			await page.goto(url, { waitUntil: "domcontentloaded" });
			const grace = new Promise<never>((_, reject) => {
				graceTimeout = setTimeout(() => {
					reject(
						lastFailure === undefined
							? notFoundError(responseGrace / 1_000)
							: new Error(
									`Gemini issued the ${rpcId} RPC but no usable response arrived within ${responseGrace / 1_000}s.`,
									{ cause: lastFailure },
								),
					);
				}, responseGrace);
			});
			return await Promise.race([promise, grace]);
		} finally {
			clearTimeout(graceTimeout);
			page.off("requestfinished", onFinished);
			page.off("requestfailed", onFailed);
		}
	});
}

async function downloadFromUrlWithExistingChrome(
	url: string,
): Promise<unknown> {
	return await newCdpPage(async (page) => {
		const { client, sessionId } = page;
		const body = waitForCdpResponseBody(page, isConversationUrl, {
			description,
			timeout: cdpTimeout,
			timeoutError: () => notFoundError(cdpTimeout / 1_000),
		});

		await client.send("Network.enable", {}, sessionId);
		await client.send("Page.enable", undefined, sessionId);
		await client.send("Page.navigate", { url }, sessionId);

		return parseBatchExecuteBody(await body);
	});
}

export async function downloadFromUrl(
	url: string,
	options: DownloadFromUrlOptions = {},
): Promise<unknown> {
	return options.existingChrome === true
		? await downloadFromUrlWithExistingChrome(url)
		: await downloadFromUrlWithPuppeteer(url);
}
