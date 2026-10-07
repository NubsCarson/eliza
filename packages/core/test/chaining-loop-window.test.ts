/** The chaining-loop defaults never claim a model window nobody registered. */
import { expect, it } from "vitest";
import { mergeChainingLoopConfig } from "../src/runtime/limits";
import {
	buildModelInputBudget,
	DEFAULT_CONTEXT_WINDOW_TOKENS,
} from "../src/runtime/model-input-budget";

// Live step-1791342572665-xpdkmf: the planner budget read a 1M window, so a
// ~296K-token request was dispatched to a 131,072-token Cerebras model.
it("budgets a default planner turn against the core window, not 1M", () => {
	const config = mergeChainingLoopConfig({});
	expect(config.contextWindowTokens).toBeUndefined();
	// Composed the way the planner builds its model-input budget.
	const budget = buildModelInputBudget({
		messages: [{ role: "user", content: "a".repeat(296_000 * 4) }],
		...(config.contextWindowTokens
			? { contextWindowTokens: config.contextWindowTokens }
			: {}),
		reserveTokens: config.compactionReserveTokens,
		estimationMode: "utf8-upper-bound",
	});
	expect(budget.contextWindowTokens).toBe(DEFAULT_CONTEXT_WINDOW_TOKENS);
	expect(budget.estimatedInputTokens).toBeGreaterThan(
		budget.dispatchThresholdTokens,
	);
});

it("keeps a caller's explicit planner window", () => {
	expect(
		mergeChainingLoopConfig({ contextWindowTokens: 131_072 })
			.contextWindowTokens,
	).toBe(131_072);
});
