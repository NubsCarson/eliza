import { expect, it, vi } from "vitest";
import { runPlannerLoop } from "../planner-loop.ts";

// Live 2026-11-10 (step-1794283618258-mlxrs8): an OWNER_REMINDERS cancel
// missed its target and both honest model replies were rejected as in-flight
// claims, because their request for the exact title followed a leading
// condition. The owner got the generic failed-step sentence.
const EVALUATOR_REPLY =
  "i couldn't find a drink water reminder set for 9am tomorrow to cancel — nothing came back under that name. if it's titled differently, tell me the exact wording and i'll kill it.";
const SYNTHESIS_REPLY =
  "i went to cancel the drink water reminder for 9am tomorrow, but it didn't come back from the store. no record under \"drink water\" matched, so nothing got cancelled. if the title is different — even slightly — give me the exact wording and i'll pull it.";

async function failedCancel(evaluatorReply: string) {
  const useModel = vi
    .fn()
    .mockResolvedValueOnce({
      text: "",
      toolCalls: [
        {
          id: "cancel",
          name: "OWNER_REMINDERS",
          arguments: { action: "cancel", title: "drink water" },
        },
      ],
    })
    .mockResolvedValue({ text: SYNTHESIS_REPLY, toolCalls: [] });
  const result = await runPlannerLoop({
    runtime: { useModel },
    context: { id: "reminder-cancel-miss" },
    tools: [{ name: "OWNER_REMINDERS", description: "Manage reminders." }],
    executeToolCall: vi.fn(async () => ({
      success: false,
      text: "No reminder matched that target.",
      data: { error: "LIFEOPS_TARGET_NOT_FOUND" },
    })),
    evaluate: vi.fn(async () => ({
      success: false,
      decision: "FINISH" as const,
      messageToUser: evaluatorReply,
    })),
  });
  return { result, useModel };
}

it.each([EVALUATOR_REPLY, SYNTHESIS_REPLY])(
  "ships a failed reply that asks for the exact title after a condition: %s",
  async (reply) => {
    const { result, useModel } = await failedCancel(reply);
    expect(result.finalMessage).toBe(reply);
    expect(useModel).toHaveBeenCalledTimes(1);
  },
);

it.each([
  "i'll cancel it now.",
  "i couldn't find it. if it's still there, i'll delete it.",
])("still rejects a promise that waits on no user input: %s", async (reply) => {
  const { result, useModel } = await failedCancel(reply);
  expect(result.finalMessage).toBe(SYNTHESIS_REPLY);
  expect(useModel).toHaveBeenCalledTimes(2);
});
