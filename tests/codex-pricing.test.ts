import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdownFromJson } from "../src/providers/codex-cli";

function renderCost(model: string, inputTokens: number, cacheWriteTokens = 0) {
	return renderMarkdownFromJson([
		{ type: "turn_context", payload: { model } },
		{
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: inputTokens,
						cached_input_tokens: 100_000,
						cache_write_tokens: cacheWriteTokens,
						output_tokens: 100_000,
					},
				},
			},
		},
	]);
}

test("Codex prices new models and applies long-context rates above 272K", () => {
	assert.match(
		renderCost("gpt-6.2-astra", 250_000, 50_000),
		/\$5\.34 \(gpt-6\.2-astra\)/,
	);
	assert.match(
		renderCost("gpt-6.3-astra", 250_000, 50_000),
		/\$5\.34 \(gpt-6\.3-astra\)/,
	);
	assert.match(
		renderCost("gpt-5.6-sol", 250_000, 50_000),
		/\$3\.86 \(gpt-5\.6-sol\)/,
	);
	assert.match(
		renderCost("gpt-6.2-sol", 272_000, 50_000),
		/\$1\.38 \(gpt-6\.2-sol\)/,
	);
	assert.match(
		renderCost("gpt-6.2-sol", 272_001, 50_000),
		/\$2\.26 \(gpt-6\.2-sol\)/,
	);
	assert.match(
		renderCost("gpt-6.1-terra", 272_000, 50_000),
		/\$0\.69 \(gpt-6\.1-terra\)/,
	);
});

test("Codex prices a dated GPT-5.4 snapshot and excludes unpublished variants", () => {
	assert.match(
		renderCost("gpt-5.4-2026-03-05", 250_000),
		/\$1\.90 \(gpt-5\.4\)/,
	);
	assert.match(
		renderCost("gpt-5.6-terra-internal", 250_000),
		/unpriced model: gpt-5\.6-terra-internal/,
	);
});
