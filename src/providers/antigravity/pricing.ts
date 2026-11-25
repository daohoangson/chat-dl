import type { AntigravityCost, AntigravityUsage } from "./models";

export interface AntigravityRequestUsage {
	stats: AntigravityUsage;
	modelName?: string | undefined;
	modelId?: string | undefined;
}

// Google entries in https://models.dev/api.json. Rates are USD per million tokens.
const neon = { input: 3, cacheRead: 0.15, output: 15 };
const hydrogen = { input: 1.5, cacheRead: 0.075, output: 7.5 };

function getRates(model?: string): typeof neon | undefined {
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
			return hydrogen;
	}
	return undefined;
}

export function estimateCost(
	requests: Iterable<AntigravityRequestUsage>,
): AntigravityCost | undefined {
	let usd: number | undefined;
	const excludedModels = new Set<string>();
	for (const { stats, modelName, modelId } of requests) {
		const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } =
			stats;
		if (!(inputTokens || cacheReadTokens || cacheWriteTokens || outputTokens)) {
			continue;
		}
		const rate = getRates(modelId) ?? getRates(modelName);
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
