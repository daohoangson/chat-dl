import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdownFromJson } from "../src/providers/claude-code";

function estimatedCost(model: string, usage: Record<string, unknown>): string {
	const markdown = renderMarkdownFromJson([
		{
			type: "assistant",
			message: {
				model,
				content: [{ type: "text", text: "Done." }],
				usage,
			},
		},
	]);
	return markdown.match(/^- \*\*Estimated cost:\*\* (.*)$/m)?.[1] ?? "";
}

test("Claude Haiku 5.5 chooses the context tier using all prompt tokens", () => {
	const usage = {
		input_tokens: 20_000,
		output_tokens: 100_000,
		cache_creation_input_tokens: 40_000,
		cache_read_input_tokens: 40_000,
		cache_creation: {
			ephemeral_5m_input_tokens: 20_000,
			ephemeral_1h_input_tokens: 20_000,
		},
	};
	assert.equal(
		estimatedCost("claude-haiku-5-5", usage),
		"$0.06 (claude-haiku-5.5)",
	);
	assert.equal(
		estimatedCost("claude-haiku-5-5", {
			...usage,
			cache_read_input_tokens: 40_001,
		}),
		"$0.29 (claude-haiku-5.5)",
	);
});

test("Claude Fable and Mythos 5.2 apply their rates and stack fast and US pricing", () => {
	const usage = {
		input_tokens: 100_000,
		output_tokens: 100_000,
		cache_creation_input_tokens: 100_000,
		cache_read_input_tokens: 200_000,
		cache_creation: {
			ephemeral_5m_input_tokens: 50_000,
			ephemeral_1h_input_tokens: 50_000,
		},
	};
	assert.equal(
		estimatedCost("claude-fable-5-2", usage),
		"$6.14 (claude-fable/mythos-5.2)",
	);
	assert.equal(
		estimatedCost("claude-mythos-5-2", {
			...usage,
			speed: "fast",
			inference_geo: "us",
		}),
		"$13.51 (claude-fable/mythos-5.2)",
	);
});

test("Claude Sonnet 5.5 charges half the Sonnet 5 cache-hit rate", () => {
	const usage = { cache_read_input_tokens: 1_000_000 };
	assert.equal(
		estimatedCost("claude-sonnet-5-5", usage),
		"$0.10 (claude-sonnet-5.5)",
	);
	assert.equal(
		estimatedCost("claude-sonnet-5", usage),
		"$0.20 (claude-sonnet-5)",
	);
});

test("Claude Opus 5.6 uses its own label and standard and Fast rates", () => {
	const usage = {
		input_tokens: 100_000,
		output_tokens: 100_000,
		cache_read_input_tokens: 200_000,
		cache_creation_input_tokens: 100_000,
		cache_creation: {
			ephemeral_5m_input_tokens: 50_000,
			ephemeral_1h_input_tokens: 50_000,
		},
	};
	assert.equal(
		estimatedCost("claude-opus-5-6", usage),
		"$3.09 (claude-opus-5.6)",
	);
	assert.equal(
		estimatedCost("claude-opus-5.6", { ...usage, speed: "fast" }),
		"$6.18 (claude-opus-5.6)",
	);
	assert.equal(
		estimatedCost("claude-opus-5-5", usage),
		"$3.09 (claude-opus-5.5)",
	);
});

test("Claude Sonnet 5.6 uses its own label and reduced cache-hit rate", () => {
	assert.equal(
		estimatedCost("claude-sonnet-5-6", { cache_read_input_tokens: 1_000_000 }),
		"$0.10 (claude-sonnet-5.6)",
	);
});
