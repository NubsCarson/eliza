/** A Stage-1 draft written beside declared work is a promise until that work runs. */
import {
  type ContextObject,
  ElizaError,
  type EvaluatorOutput,
  type JsonValue,
  type PlannerTrajectory,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";
import { stageOneEvent } from "./planner-fixtures";

const DRAFT =
  "Already handled. It is not coming up, so there is nothing to cancel.";

function stageOneContext(
  plan: Record<string, JsonValue>,
  metadata: ContextObject["metadata"] = {},
): ContextObject {
  return {
    id: "stage-one-draft",
    metadata,
    events: [
      stageOneEvent({
        plan: {
          replyEffectStatus: "none",
          reply: DRAFT,
          candidateActions: ["OWNER_REMINDERS"],
          ...plan,
        },
      }),
    ],
  };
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
                    title: "bill",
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
                    text: "Cancelled the bill reminder.",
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
        text: "Cancelled reminder: Pay the bill.",
        userFacingText: "Cancelled reminder: Pay the bill.",
      };
    },
    evaluate: async (args) => {
      order.push("evaluate");
      return evaluate(args);
    },
  });
  return { result, order };
}

// A judge that accepts the unexecuted draft while no step has run and
// confirms the recorded outcome after one has.
const acceptDraftWithoutWork =
  (draft: string) =>
  ({ trajectory }: { trajectory: PlannerTrajectory }): EvaluatorOutput =>
    trajectory.steps.some((step) => step.toolCall && step.result)
      ? {
          success: true,
          decision: "FINISH",
          thought: "The reminder was cancelled.",
          messageToUser: "Cancelled the bill reminder.",
        }
      : {
          success: true,
          decision: "FINISH",
          thought: "Stage 1 already answered.",
          messageToUser: draft,
        };

describe("unexecuted Stage-1 draft", () => {
  it("plans a Calendar read Stage 1 bound as required", async () => {
    const { result, order } = await runDraftTurn(
      stageOneContext(
        { contexts: ["general"], intents: ["find the design review call"] },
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
      acceptDraftWithoutWork(DRAFT),
    );
    expect(order[0]).toBe("planner");
    expect(result.finalMessage).not.toBe(DRAFT);
  });

  it("plans a draft that asserts a tracked item's state", async () => {
    // A reminder's state with no read behind it.
    const claim =
      "Already handled. I could not find that bill reminder, so it is not coming up and there is nothing to cancel.";
    const { result, order } = await runDraftTurn(
      stageOneContext({
        contexts: ["tasks"],
        intents: ["cancel the bill reminder"],
        reply: claim,
      }),
      acceptDraftWithoutWork(claim),
    );
    expect(order.slice(0, 2)).toEqual(["planner", "tool"]);
    expect(result.finalMessage).toBe("Cancelled the bill reminder.");
  });

  it("plans the request when judging the draft fails before output", async () => {
    let judged = 0;
    const { result, order } = await runDraftTurn(
      stageOneContext({
        contexts: ["tasks"],
        intents: ["cancel the bill reminder"],
      }),
      (args) => {
        if (judged++ === 0)
          throw new ElizaError(
            "Structured output stopped making JSON progress; the incomplete request was aborted.",
            { code: "STRUCTURED_OUTPUT_STALLED" },
          );
        return acceptDraftWithoutWork(DRAFT)(args);
      },
    );
    expect(order.slice(0, 3)).toEqual(["evaluate", "planner", "tool"]);
    expect(result.finalMessage).toBe("Cancelled the bill reminder.");
  });
});

describe("pending Stage-1 draft", () => {
  // A long progress-only draft Stage 1 marked pending: it promises work.
  const PROGRESS =
    "On it. Pulling your calendar for Thursday and checking the design review call now, hang tight.";
  const context = stageOneContext({
    contexts: ["calendar"],
    intents: ["check the design review call on thursday"],
    replyEffectStatus: "pending",
    reply: PROGRESS,
  });

  it("does not ship as the answer of a surface with no capability", async () => {
    const declined = "I can't reach your calendar from here.";
    let calls = 0;
    const result = await runPlannerLoop({
      runtime: {
        useModel: async () => {
          calls++;
          return {
            text: "",
            toolCalls: [
              {
                id: "reply",
                name: "REPLY",
                arguments: { text: declined, eliza_turn_scope: "final" },
              },
            ],
          };
        },
      },
      context,
      stageOneReplyText: PROGRESS,
      tools: [
        {
          name: "REPLY",
          description: "Reply to the user.",
          parameters: { type: "object", properties: {} },
        },
      ],
      executeToolCall: async () => ({ success: true }),
    });
    expect(calls).toBe(1);
    expect(result.finalMessage).toBe(declined);
  });

  it("does not ship when the required tool never ran", async () => {
    await expect(
      runPlannerLoop({
        // The planner never calls the tool and offers no answer of its own.
        runtime: { useModel: async () => ({ text: "", toolCalls: [] }) },
        context,
        stageOneReplyText: PROGRESS,
        requireNonTerminalToolCall: true,
        tools: [
          {
            name: "CALENDAR_SEARCH_EVENTS",
            description: "Search calendar events.",
            parameters: { type: "object", properties: {} },
          },
        ],
        executeToolCall: async () => ({ success: true }),
      }),
    ).rejects.toMatchObject({ kind: "required_tool_misses" });
  });
});
