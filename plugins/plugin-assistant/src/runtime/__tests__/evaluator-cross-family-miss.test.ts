/**
 * Live 2026-10-07 (step-1791366166432-2urc1s): TRIGGER_DELETE returned
 * TRIGGER_NOT_FOUND and the evaluator finished "it won't go off at 6:02.
 * nothing to flip." while the owner reminder stayed active and fired.
 */
import type { ContextObject, PlannerTrajectory } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runEvaluator } from "../evaluator";

const CROSS_FAMILY_RULE =
  "A failed or not-found result proves absence only in that tool's own store.";

function evaluate(success: boolean) {
  const context: ContextObject = {
    id: "electric-cancel",
    metadata: {
      plannerToolNames: ["TRIGGER_DELETE", "OWNER_REMINDERS_DELETE"],
    },
  };
  const trajectory: PlannerTrajectory = {
    context,
    outcomeIntents: ["cancel the 6:02 am pay the electric bill reminder"],
    steps: [
      {
        iteration: 1,
        toolCall: {
          id: "delete-trigger",
          name: "TRIGGER_DELETE",
          params: { displayName: "pay the electric bill" },
        },
        result: success
          ? { success: true, text: "Deleted trigger: pay the electric bill." }
          : {
              success: false,
              error: "TRIGGER_NOT_FOUND",
              text: "No triggers exist.",
            },
      },
    ],
    evaluatorOutputs: [],
    plannedQueue: [],
  };
  const requests: string[] = [];
  return runEvaluator({
    runtime: {
      useModel: async (_type, params) => {
        requests.push(JSON.stringify(params.messages));
        return JSON.stringify({
          success: false,
          decision: "CONTINUE",
          thought: "Check the owner reminder.",
        });
      },
    },
    context,
    trajectory,
  }).then(() => requests);
}

describe("evaluator cross-family miss", () => {
  it("tells the evaluator a miss proves absence only in its own store", async () => {
    const [request] = await evaluate(false);
    expect(request).toContain(CROSS_FAMILY_RULE);
  });

  it("adds nothing when every step succeeded", async () => {
    const [request] = await evaluate(true);
    expect(request).not.toContain(CROSS_FAMILY_RULE);
  });
});
