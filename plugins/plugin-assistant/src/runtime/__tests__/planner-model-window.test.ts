/**
 * Live planner stages recorded modelInputBudget.contextWindowTokens=1000000
 * (the chaining-loop default) for a 131,072-token model while Stage-1 and the
 * evaluator recorded the real window; a 297K-token planner request reached
 * the provider (step-1791342572665-xpdkmf).
 */
import type { RecordedStage, TrajectoryRecorder } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";

type Request = {
  providerOptions?: { eliza?: { modelInputBudget?: Record<string, unknown> } };
  prepareModelAttempt?: (
    attempt: Record<string, unknown>,
    request: Record<string, unknown>,
  ) => Promise<void> | void;
};

describe("planner model input budget", () => {
  it("uses the dispatched registration's declared window", async () => {
    const dispatchedWindows: unknown[] = [];
    const stages: RecordedStage[] = [];
    const recorder = {
      recordStage: async (_id: string, stage: RecordedStage) => {
        stages.push(stage);
      },
    } as unknown as TrajectoryRecorder;
    await runPlannerLoop({
      runtime: {
        useModel: async (_type: unknown, request: Request) => {
          // The runtime prepares each resolved registration on its own copy.
          const dispatched: Request = { ...request };
          await request.prepareModelAttempt?.(
            {
              modelType: "ACTION_PLANNER",
              provider: "openai",
              metadata: { contextWindowTokens: 131_072 },
            },
            dispatched as Record<string, unknown>,
          );
          dispatchedWindows.push(
            dispatched.providerOptions?.eliza?.modelInputBudget
              ?.contextWindowTokens,
          );
          return {
            text: "",
            toolCalls: [
              {
                id: "reply",
                name: "REPLY",
                arguments: { text: "jotted.", eliza_turn_scope: "final" },
              },
            ],
          };
        },
      },
      context: { id: "window", events: [] },
      tools: [
        {
          name: "REPLY",
          description: "Reply to the user.",
          parameters: {
            type: "object",
            properties: { text: { type: "string" } },
          },
        },
      ],
      executeToolCall: async () => ({ success: true }),
      recorder,
      trajectoryId: "trajectory-window",
    });
    expect(dispatchedWindows).toEqual([131_072]);
    const planner = stages.find((stage) => stage.kind === "planner");
    expect(
      (
        planner?.model?.providerOptions as
          | Request["providerOptions"]
          | undefined
      )?.eliza?.modelInputBudget?.contextWindowTokens,
    ).toBe(131_072);
  });
});
