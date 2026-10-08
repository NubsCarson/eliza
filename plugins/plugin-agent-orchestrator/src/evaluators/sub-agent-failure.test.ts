/**
 * Unit tests for sub-agent failure evaluator: validates evaluator metadata.
 */
import { describe, expect, it } from "vitest";
import { subAgentFailureResponseEvaluator } from "./sub-agent-failure.ts";

describe("sub-agent-failure", () => {
  it("defines response handler evaluator with priority and name", () => {
    expect(subAgentFailureResponseEvaluator.name).toBe(
      "agent-orchestrator.sub-agent-failure",
    );
    expect(subAgentFailureResponseEvaluator.priority).toBe(10);
  });
});
