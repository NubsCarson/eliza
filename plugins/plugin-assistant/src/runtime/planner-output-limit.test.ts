/** Bounds the single compact replan after a planner response stops at its output-token ceiling. */

import { ElizaError } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "./planner-loop.ts";

const outputStopped = (finishReason = "length") =>
  new ElizaError(
    `[openai] Model output did not complete successfully (${finishReason}).`,
    {
      code: "MODEL_OUTPUT_INCOMPLETE",
      context: { provider: "openai", finishReason },
    },
  );

const answer = JSON.stringify({
  completed: true,
  toolCalls: [],
  messageToUser: "latest tag is v2.1.0.",
});

describe("planner output-limit stop", () => {
  it("replans once with a compact-output instruction", async () => {
    const prompts: string[] = [];
    const result = await runPlannerLoop({
      context: { id: "output-limit-replan", events: [] },
      runtime: {
        useModel: async (_type, params) => {
          prompts.push(JSON.stringify(params.messages));
          if (prompts.length === 1) throw outputStopped();
          return answer;
        },
      },
      executeToolCall: async () => ({ success: true }),
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("output token limit");
    expect(prompts[1]).toContain("reached the output token limit");
    expect(result.finalMessage).toBe("latest tag is v2.1.0.");
  });

  it("propagates a repeated stop without a third call", async () => {
    let calls = 0;
    await expect(
      runPlannerLoop({
        context: { id: "output-limit-repeat", events: [] },
        runtime: {
          useModel: async () => {
            calls++;
            throw outputStopped();
          },
        },
        executeToolCall: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ code: "MODEL_OUTPUT_INCOMPLETE" });
    expect(calls).toBe(2);
  });

  it("propagates another incomplete output without a replan", async () => {
    let calls = 0;
    await expect(
      runPlannerLoop({
        context: { id: "output-limit-excluded", events: [] },
        runtime: {
          useModel: async () => {
            calls++;
            throw outputStopped("content_filter");
          },
        },
        executeToolCall: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ code: "MODEL_OUTPUT_INCOMPLETE" });
    expect(calls).toBe(1);
  });

  it("ends a coding turn on the stop without a replan", async () => {
    let calls = 0;
    const result = await runPlannerLoop({
      codingMode: true,
      context: { id: "output-limit-coding", events: [] },
      runtime: {
        useModel: async () => {
          calls++;
          throw outputStopped();
        },
      },
      executeToolCall: async () => ({ success: true }),
    });
    expect(result.terminalFailure).toMatchObject({
      code: "MODEL_OUTPUT_INCOMPLETE",
    });
    expect(calls).toBe(1);
  });
});
