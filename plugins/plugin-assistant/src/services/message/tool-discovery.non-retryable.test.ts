/**
 * Argument-validation coaching failures are deterministic: the identical
 * DISCOVER_ACTIONS call fails the same way every time. They must carry the
 * structural non-retryable marker so the planner loop skips an identical
 * repeat with feedback instead of executing it until the repeated-failure
 * limit throws (live 2026-10-07, step-1791370969812-2lciqv: three identical
 * rejected discovery calls, then "Repeated tool failure limit exceeded").
 */
import type { IAgentRuntime, Memory, PlannerTrajectory } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { partitionRedundantSucceededCalls } from "../../runtime/planner-loop.ts";
import { createPlannerToolDiscoveryAction } from "./tool-discovery.ts";

const runtime = {} as IAgentRuntime;
const message = { content: { text: "" } } as Memory;

describe("DISCOVER_ACTIONS coaching failures", () => {
  it.each([
    ["an unknown mode", { mode: "list" }],
    ["a blank name beside a query", { names: [""], query: "create new note" }],
    ["an empty load without task context", {}],
  ])(
    "marks %s non-retryable and skips the identical repeat",
    async (_label, params) => {
      const discovery = createPlannerToolDiscoveryAction(
        [{ name: "NOTES_CREATE", description: "Create a note" }],
        () => {},
      );
      const result = await discovery.handler?.(runtime, message, undefined, {
        parameters: params,
      });
      expect(result?.success).toBe(false);
      expect(result?.data).toMatchObject({
        coachingFailure: true,
        retryable: false,
      });
      const call = { id: "repeat", name: "DISCOVER_ACTIONS", params };
      const trajectory = {
        archivedSteps: [],
        steps: [{ toolCall: { ...call, id: "first" }, result }],
      } as unknown as PlannerTrajectory;
      expect(partitionRedundantSucceededCalls([call], trajectory)).toEqual({
        fresh: [],
        redundant: [],
        nonRetryable: [call],
      });
    },
  );
});
