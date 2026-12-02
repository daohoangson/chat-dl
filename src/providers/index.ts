import * as v from "valibot";
import {
	type CacheValue,
	getProviderByPath as getProviderByLocation,
	getProviderByUrl,
	hasAntigravitySessionFilename,
	isLocalPath,
	type Provider,
	parseSchemaOrThrow,
} from "../common";
import type { ForkMarkdownLinks } from "../common/forks";
import type { ProtectText } from "../common/secrets";
import * as antigravity from "./antigravity";
import * as chatgpt from "./chatgpt";
import * as claude from "./claude";
import * as claudeCode from "./claude-code";
import * as codexCli from "./codex-cli";
import { readFirstLine } from "./first-line";
import * as gemini from "./gemini";
import * as grok from "./grok";
import * as kiro from "./kiro";

export interface DownloadOptions {
	existingChrome?: boolean;
}

// Each provider's JSONL lines have a distinct top-level shape, verified
// against every local session file:
//   claude-code: flat, top-level "type", no "payload"
//   codex-cli:   wrapped, top-level "type" AND top-level "payload"
//   kiro:        wrapped, top-level "payload" only ("type" lives inside it)
// This lets a relocated/copied .jsonl file still self-identify by content
// when its path no longer matches any provider's known directory.
function detectProviderByContent(path: string): Provider | undefined {
	const firstLine = readFirstLine(path);
	if (!firstLine) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(firstLine);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return undefined;
	}

	const hasType = "type" in parsed;
	const hasPayload = "payload" in parsed;
	if (hasPayload && hasType) return "codex-cli";
	if (hasPayload) return "kiro";
	if (hasType) return "claude-code";
	return undefined;
}

// Check known directories first. A copied session can still be recognized by
// its first JSONL line or, for a UUID-named database, its SQLite schema.
export function getProviderByPath(path: string): Provider | undefined {
	const byLocation = getProviderByLocation(path);
	if (byLocation) return byLocation;
	if (
		hasAntigravitySessionFilename(path) &&
		antigravity.isSessionDatabase(path)
	) {
		return "antigravity";
	}
	if (!path.endsWith(".jsonl")) return undefined;
	return detectProviderByContent(path);
}

export async function downloadJsonFromUrl(
	url: string,
	options: DownloadOptions = {},
) {
	const provider = getProviderByUrl(url);
	let cacheValue: CacheValue<unknown>;
	switch (provider) {
		case "chatgpt":
			cacheValue = await chatgpt.downloadJsonFromUrl(url);
			break;
		case "claude":
			cacheValue = await claude.downloadJsonFromUrl(url, options);
			break;
		case "gemini":
			cacheValue = await gemini.downloadJsonFromUrl(url, options);
			break;
		case "grok":
			cacheValue = await grok.downloadJsonFromUrl(url);
			break;
		default:
			throw new Error(`Unsupported URL: ${url}`);
	}

	return { provider, json: cacheValue.value };
}

export function parseJsonFromPath(path: string) {
	const provider = getProviderByPath(path);
	switch (provider) {
		case "antigravity":
			return { provider, json: antigravity.parseJsonFromPath(path) };
		case "claude-code": {
			const lines = claudeCode.parseJsonlFromPath(path);
			return { provider, json: lines };
		}
		case "codex-cli": {
			const lines = codexCli.parseJsonlFromPath(path);
			return { provider, json: lines };
		}
		case "kiro": {
			const lines = kiro.parseJsonlFromPath(path);
			return { provider, json: lines };
		}
		default:
			throw new Error(`Unsupported file type: ${path}`);
	}
}

export function renderMarkdownFromJson(
	input: unknown,
	protect?: ProtectText,
	skipToolOutputs = false,
) {
	const parsed: { provider: Provider; json: unknown } = parseSchemaOrThrow(
		v.object({
			provider: v.picklist([
				"antigravity",
				"chatgpt",
				"claude",
				"claude-code",
				"codex-cli",
				"gemini",
				"grok",
				"kiro",
			]),
			json: v.unknown(),
		}),
		input,
	);

	const { provider, json } = parsed;
	switch (provider) {
		case "antigravity":
			return antigravity.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "chatgpt":
			return chatgpt.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "claude":
			return claude.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "claude-code":
			return claudeCode.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "codex-cli":
			return codexCli.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "kiro":
			return kiro.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "gemini":
			return gemini.renderMarkdownFromJson(json, protect, skipToolOutputs);
		case "grok":
			return grok.renderMarkdownFromJson(json, protect, skipToolOutputs);
	}
}

export async function renderMarkdownFromUrl(
	url: string,
	options: DownloadOptions = {},
	protect?: ProtectText,
	skipToolOutputs = false,
) {
	const provider = getProviderByUrl(url);
	switch (provider) {
		case "chatgpt":
			return await chatgpt.renderMarkdownFromUrl(url, protect, skipToolOutputs);
		case "claude":
			return await claude.renderMarkdownFromUrl(
				url,
				options,
				protect,
				skipToolOutputs,
			);
		case "gemini":
			return await gemini.renderMarkdownFromUrl(
				url,
				options,
				protect,
				skipToolOutputs,
			);
		case "grok":
			return await grok.renderMarkdownFromUrl(url, protect, skipToolOutputs);
	}

	throw new Error(`Unsupported URL: ${url}`);
}

export function renderMarkdownFromPath(
	path: string,
	discoveryContext?: codexCli.SessionDiscoveryContext,
	protect?: ProtectText,
	skipToolOutputs = false,
	forkLinks?: ForkMarkdownLinks,
) {
	const provider = getProviderByPath(path);
	switch (provider) {
		case "antigravity":
			return antigravity.renderMarkdownFromPath(path, protect, skipToolOutputs);
		case "claude-code":
			return claudeCode.renderMarkdownFromPath(
				path,
				false,
				protect,
				skipToolOutputs,
				forkLinks,
			);
		case "codex-cli":
			return codexCli.renderMarkdownFromPath(
				path,
				discoveryContext,
				false,
				protect,
				skipToolOutputs,
				forkLinks,
			);
		case "kiro":
			return kiro.renderMarkdownFromPath(path, false, protect, skipToolOutputs);
		default:
			throw new Error(`Unsupported file type: ${path}`);
	}
}

export function shouldSkipSubagentPath(
	path: string,
	discoveryContext?: codexCli.SessionDiscoveryContext,
): boolean {
	return (
		getProviderByPath(path) === "codex-cli" &&
		codexCli.isSubagentSessionPath(path, discoveryContext)
	);
}

export const createCodexSessionDiscoveryContext =
	codexCli.createSessionDiscoveryContext;

export type { SessionDiscoveryContext } from "./codex-cli";

// Directories whose contents are sub-agent transcripts rendered inline by
// their parent session (see each provider's own isSubagentDirectory), not
// standalone sessions. Codex CLI has no equivalent: its subagent transcripts
// are flat siblings of regular sessions, indistinguishable by path alone, so
// they're excluded per-file via shouldSkipSubagentPath instead.
export function shouldSkipSubagentDirectory(name: string): boolean {
	return claudeCode.isSubagentDirectory(name) || kiro.isSubagentDirectory(name);
}

export { isLocalPath };
