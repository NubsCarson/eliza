/** The planner's rescue synthesis is recorded as a replyRecovery trajectory stage. */
import type { RecordedStage, TrajectoryRecorder } from "@elizaos/core";
import { expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";

it("records the planner's rescue synthesis", async () => {
  const stages: RecordedStage[] = [];
  const recorder = {
    recordStage: async (_id: string, stage: RecordedStage) => {
      stages.push(stage);
    },
  } as unknown as TrajectoryRecorder;
  let calls = 0;
  await runPlannerLoop({
    runtime: {
      useModel: async () => {
        calls++;
        if (calls === 1)
          return {
            text: "",
            toolCalls: [
              {
                id: "fetch",
                name: "WEB_FETCH",
                arguments: { eliza_turn_scope: "final" },
              },
            ],
          };
        // The forced synthesis yields only a bare acknowledgement.
        if (calls === 2)
          return JSON.stringify({
            thought: "Fetched.",
            toolCalls: [],
            messageToUser: "on it.",
            completed: true,
          });
        return "the page says the release is v2.4.";
      },
    },
    context: { id: "rescue", events: [] },
    tools: [
      {
        name: "WEB_FETCH",
        description: "Fetch a page.",
        parameters: { type: "object", properties: {} },
      },
    ],
    executeToolCall: async () => ({
      success: true,
      text: "Release v2.4 is out.",
      userFacingText: "Release v2.4 is out.",
    }),
    evaluate: async () => ({
      success: true,
      decision: "FINISH",
      thought: "Fetched.",
      messageToUser: "on it.",
    }),
    recorder,
    trajectoryId: "trajectory-rescue",
  });
  expect(calls).toBe(3);
  const rescue = stages.filter((stage) => stage.kind === "replyRecovery");
  expect(rescue).toHaveLength(1);
  expect(rescue[0]?.model).toMatchObject({
    modelType: "TEXT_LARGE",
    response: "the page says the release is v2.4.",
  });
});
