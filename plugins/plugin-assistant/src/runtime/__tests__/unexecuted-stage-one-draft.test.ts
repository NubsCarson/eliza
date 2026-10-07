/**
 * A Stage-1 draft written beside declared work never ran that work. Live
 * 2026-10-07: "nothing to cancel" shipped for an active reminder with no read
 * (step-1791366212767-kjm9fv) and "the lookup didn't come back" shipped for a
 * Calendar search that never ran (step-1791366335180-fii8zp).
 */
import type { CalendarReadBinding } from "@elizaos/contracts";
import {
  type ContextObject,
  ElizaError,
  type EvaluatorOutput,
  type PlannerTrajectory,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runEvaluator } from "../evaluator";
import { runPlannerLoop } from "../planner-loop";

const DRAFT = "already handled. it's not coming up at 6:02. nothing to cancel.";

function stageOneContext(
  plan: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): ContextObject {
  return {
    id: "stage-one-draft",
    metadata,
    events: [
      {
        id: "stage1",
        type: "message_handler",
        source: "message-service",
        metadata: {
          plan: {
            replyEffectStatus: "none",
            reply: DRAFT,
            candidateActions: ["OWNER_REMINDERS"],
            ...plan,
          },
        },
      },
    ],
  } as ContextObject;
}

async function runDraftTurn(
  context: ContextObject,
  evaluate: (args: {
    trajectory: PlannerTrajectory;
  }) => Promise<EvaluatorOutput> | EvaluatorOutput,
) {
  const order: string[] = [];
  let plannerCalls = 0;
  const result = await runPlannerLoop({
    runtime: {
      useModel: async () => {
        order.push("planner");
        return ++plannerCalls === 1
          ? {
              text: "",
              toolCalls: [
                {
                  id: "cancel",
                  name: "OWNER_REMINDERS",
                  arguments: {
                    action: "cancel",
                    title: "electric bill",
                    eliza_turn_scope: "final",
                  },
                },
              ],
            }
          : {
              text: "",
              toolCalls: [
                {
                  id: "reply",
                  name: "REPLY",
                  arguments: {
                    text: "cancelled the electric bill one.",
                    eliza_turn_scope: "final",
                  },
                },
              ],
            };
      },
    },
    context,
    requireNonTerminalToolCall: true,
    tools: [
      {
        name: "OWNER_REMINDERS",
        description: "Create, list or cancel owner reminders.",
        parameters: { type: "object", properties: {} },
      },
    ],
    executeToolCall: async () => {
      order.push("tool");
      return {
        success: true,
        text: "Cancelled reminder: Pay the electric bill.",
        userFacingText: "Cancelled reminder: Pay the electric bill.",
      };
    },
    evaluate: async (args) => {
      order.push("evaluate");
      return evaluate(args);
    },
  });
  return { result, order };
}

// The judge a weak model plays live: with no executed step it accepts the
// unexecuted draft; after a step it confirms the recorded outcome.
const acceptDraftWithoutWork = ({
  trajectory,
}: {
  trajectory: PlannerTrajectory;
}): EvaluatorOutput =>
  trajectory.steps.some((step) => step.toolCall && step.result)
    ? {
        success: true,
        decision: "FINISH",
        thought: "The reminder was cancelled.",
        messageToUser: "cancelled the electric bill one.",
      }
    : {
        success: true,
        decision: "FINISH",
        thought: "Stage 1 already answered.",
        messageToUser: DRAFT,
      };

describe("unexecuted Stage-1 draft", () => {
  it("plans a Calendar read Stage 1 bound as required", async () => {
    const { result, order } = await runDraftTurn(
      stageOneContext(
        { contexts: ["general"], intents: ["find the theo call"] },
        {
          calendarReadBindings: [
            {
              intentId: "intent:1",
              operation: "search_events",
              execution: "required",
            },
          ],
        },
      ),
      acceptDraftWithoutWork,
    );
    expect(order[0]).toBe("planner");
    expect(result.finalMessage).not.toBe(DRAFT);
  });

  it("plans a draft that asserts a tracked item's state", async () => {
    // The live kjm9fv draft: a reminder's state with no read behind it.
    const claim =
      "already handled. i couldn't find that electric reminder in the trigger store the first time you asked, so it's not coming up at 6:02. nothing to cancel.";
    const { result, order } = await runDraftTurn(
      stageOneContext({
        contexts: ["tasks"],
        intents: ["cancel the electric bill reminder"],
        reply: claim,
      }),
      ({ trajectory }) =>
        trajectory.steps.some((step) => step.toolCall && step.result)
          ? acceptDraftWithoutWork({ trajectory })
          : {
              success: true,
              decision: "FINISH",
              thought: "Stage 1 already answered.",
              messageToUser: claim,
            },
    );
    expect(order.slice(0, 2)).toEqual(["planner", "tool"]);
    expect(result.finalMessage).toBe("cancelled the electric bill one.");
  });

  it("plans the request when judging the draft fails before output", async () => {
    let judged = 0;
    const { result, order } = await runDraftTurn(
      stageOneContext({
        contexts: ["tasks"],
        intents: ["cancel the electric bill reminder"],
      }),
      (args) => {
        if (judged++ === 0)
          throw new ElizaError(
            "Structured output stopped making JSON progress; the incomplete request was aborted.",
            { code: "STRUCTURED_OUTPUT_STALLED" },
          );
        return acceptDraftWithoutWork(args);
      },
    );
    expect(order.slice(0, 3)).toEqual(["evaluate", "planner", "tool"]);
    expect(result.finalMessage).toBe("cancelled the electric bill one.");
  });
});

describe("required Calendar read never attempted", () => {
  const requestedAt = Date.parse("2026-10-07T09:45:35Z");
  const binding: CalendarReadBinding = {
    intentId: "intent:1",
    operation: "search_events",
    execution: "required",
    sourceMessageId: "theo-cancel",
    roomId: "owner-room",
    actorId: "owner",
    requestedAt,
  };
  const context: ContextObject = {
    id: "theo-cancel",
    metadata: {
      messageId: binding.sourceMessageId,
      roomId: binding.roomId,
      actorId: binding.actorId,
      calendarReadBindings: [binding],
    },
  };
  // The recorded fii8zp verdicts: blocked coverage, no step behind it.
  const blockedFinish: EvaluatorOutput = {
    success: false,
    decision: "FINISH",
    thought: "The event was never created, so there is nothing to cancel.",
    messageToUser:
      "i couldn't confirm the theo call on your calendar. the lookup didn't come back.",
    requestFullyCovered: false,
    outcomeCoverage: [
      { intentId: "intent:1", status: "blocked", evidenceStepIds: [] },
    ],
  };
  const trajectory = (
    evaluatorOutputs: EvaluatorOutput[] = [],
  ): PlannerTrajectory => ({
    context,
    outcomeIntents: ["search calendar for the theo call event"],
    steps: [],
    evaluatorOutputs,
    plannedQueue: [],
  });

  it("continues so the read runs instead of reporting a lookup that never ran", async () => {
    const result = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(blockedFinish) },
      context,
      trajectory: trajectory(),
    });
    expect(result.decision).toBe("CONTINUE");
    expect(result.messageToUser).toBeUndefined();
    expect(result.thought).toContain("CALENDAR_SEARCH_EVENTS");
  });

  it("tells a later review the read was not run, not that it failed", async () => {
    const first = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(blockedFinish) },
      context,
      trajectory: trajectory(),
    });
    const requests: string[] = [];
    await runEvaluator({
      runtime: {
        useModel: async (_type, params) => {
          requests.push(JSON.stringify(params.messages));
          return JSON.stringify({
            ...blockedFinish,
            success: true,
            requestFullyCovered: true,
            outcomeCoverage: [
              {
                intentId: "intent:1",
                status: "completed",
                evidenceStepIds: ["step:1"],
              },
            ],
          });
        },
      },
      context,
      trajectory: trajectory([first]),
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("was not run in this turn");
    expect(requests[1]).not.toContain("no successful");
  });
});
