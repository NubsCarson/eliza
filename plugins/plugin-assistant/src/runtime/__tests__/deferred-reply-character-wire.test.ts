import type {
  ChatMessage,
  ContextObject,
  PlannerTrajectory,
} from "@elizaos/core";
import { expect, it } from "vitest";
import { runEvaluator } from "../evaluator";

const result = {
  success: true,
  transcriptVisibility: "internal",
  modelReplyRequired: true,
  effectReceipts: [
    {
      receiptId: "exact-receipt",
      outcome: "applied",
      commit: { id: "exact-commit" },
    },
  ],
  data: {
    definition: { title: "exact title\n" },
    replyGrounding: JSON.stringify({
      scenario: "saved_definition",
      intent: "Remind me here in two minutes.",
      instructions: ["Never claim notification delivery from a saved plan."],
      context: {
        created: {
          dueAt: "2026-10-06T01:11:07.292Z",
          notificationChannels: ["in_app"],
        },
      },
      canonicalFallback: "Saved the reminder.",
    }),
  },
};

it("the evaluator compacts only its stage wire and keeps the deferred reply grounding complete", async () => {
  const context: ContextObject = {
    id: "deferred-reply-evaluator",
    events: [],
  };
  const trajectory: PlannerTrajectory = {
    context,
    steps: [],
    archivedSteps: [],
    plannedQueue: [],
    evaluatorOutputs: [],
    modelHistory: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call",
            toolName: "OWNER_REMINDERS_CREATE",
            output: { type: "text", value: JSON.stringify(result, null, 2) },
          },
        ],
      },
    ] as ChatMessage[],
  };
  const before = structuredClone(trajectory);
  let captured: ChatMessage[] = [];
  await runEvaluator({
    context,
    trajectory,
    runtime: {
      useModel: async (_type, input) => {
        captured = input.messages;
        return JSON.stringify({
          thought: "Continue the remaining work.",
          success: false,
          decision: "CONTINUE",
          replyEffectStatus: "none",
        });
      },
    },
  });
  const tool = captured.find((message) => message.role === "tool");
  const content = tool?.content as Array<{ output: { value: string } }>;
  expect(content[0].output.value).toBe(JSON.stringify(result));
  expect(trajectory).toEqual(before);
});
