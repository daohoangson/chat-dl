import type { AntigravityCost, AntigravityUsage } from "./models";

export interface AntigravityRequestUsage {
	stats: AntigravityUsage;
	modelName?: string | undefined;
	modelId?: string | undefined;
	timestamp?: string | undefined;
}

// Google entries in https://models.dev/api.json. Rates are USD per million tokens.
// Published rate changes and the Pro context tier follow https://aistudio.google.com/docs/pricing.
const neon = { input: 3, cacheRead: 0.15, output: 15 };
const hydrogenHelium = { input: 1.5, cacheRead: 0.075, output: 7.5 };
const carbonArgonIntro = { input: 2, cacheRead: 0.1, output: 10 };
const carbonArgon = { input: 4, cacheRead: 0.2, output: 20 };
const flashIntro = { input: 0.75, cacheRead: 0.075, output: 3.75 };
const flash38 = { input: 1.5, cacheRead: 0.15, output: 7.5 };
const pro = { input: 2, cacheRead: 0.2, output: 12 };
const proLong = { input: 4, cacheRead: 0.4, output: 18 };
const december2026 = Date.UTC(2026, 11, 1);
const january2027 = Date.UTC(2027, 0, 1);

function getRates(
	model: string | undefined,
	createdAt: number,
	promptTokens: number,
): typeof neon | undefined {
	const id = model
		?.trim()
		.toLowerCase()
		.replace(/^(?:models|google)\//, "")
		.replace(/[()]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-(?:tiered-)?(?:low|medium|high|xhigh|extra(?:-high)?)$/, "");
	switch (id) {
		case "gemini-4-neon":
			return neon;
		case "gemini-4-hydrogen":
		case "gemini-helium":
			return hydrogenHelium;
		case "gemini-4-argon":
		case "gemini-4-carbon":
			return createdAt >= december2026 ? carbonArgon : carbonArgonIntro;
		case "gemini-3.8-flash":
		case "gemini-3.6-flash":
			return createdAt >= january2027 ? flash38 : flashIntro;
		case "gemini-3.7-flash":
			return flashIntro;
		case "gemini-3.1-pro":
		case "gemini-3.1-pro-preview":
		case "gemini-3.1-pro-preview-customtools":
			return promptTokens > 200_000 ? proLong : pro;
	}
	return undefined;
}

export function estimateCost(
	requests: Iterable<AntigravityRequestUsage>,
): AntigravityCost | undefined {
	let usd: number | undefined;
	const excludedModels = new Set<string>();
	for (const { stats, modelName, modelId, timestamp } of requests) {
		const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } =
			stats;
		if (!(inputTokens || cacheReadTokens || cacheWriteTokens || outputTokens)) {
			continue;
		}
		const createdAt = Date.parse(timestamp ?? "");
		const promptTokens = inputTokens + cacheReadTokens;
		const rate =
			getRates(modelId, createdAt, promptTokens) ??
			getRates(modelName, createdAt, promptTokens);
		if (!rate || cacheWriteTokens) {
			excludedModels.add(modelName || modelId || "unknown model");
			continue;
		}
		// Antigravity stores uncached input and cache reads separately.
		// Its output total already includes reasoning.
		usd =
			(usd ?? 0) +
			(inputTokens * rate.input +
				cacheReadTokens * rate.cacheRead +
				outputTokens * rate.output) /
				1_000_000;
	}
	return usd === undefined && excludedModels.size === 0
		? undefined
		: { usd, excludedModels: [...excludedModels].sort() };
}
