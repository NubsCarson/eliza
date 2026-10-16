/**
 * A turn whose only work is handing a task to a background agent. Once the
 * handoff is accepted, the planner loop leaves the reply to the message
 * layer's answerless tool-turn report (Stage 1's acknowledgement) instead of
 * forcing a synthesis and a rescue. The delivered text is pinned by
 * pipeline.held-handoff-ack.test.ts.
 */
import type { Action, PlannerToolResult } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { subPlannerResultToPlannerToolResult } from "../../services/message/planned-tool";
import { HANDLED_STEP_FALLBACK_MESSAGE, runPlannerLoop } from "../planner-loop";
import { runSubPlanner } from "../sub-planner";
import { ACCEPTED_SPAWN_RECEIPT, plannerToolCall } from "./planner-fixtures";

const SYNTHESIZED = "The build is running in the background.";

const spawnResult = {
  success: true,
  text: 'Spawned coding sub-agent "demo page" (claude). It is working asynchronously — its result is not available yet and will arrive as a follow-up message.',
  effectReceipts: [ACCEPTED_SPAWN_RECEIPT],
  data: { actionName: "TASKS_SPAWN_AGENT" },
  continueChain: false,
} satisfies PlannerToolResult;

const readResult = {
  success: true,
  text: "Two open tasks.",
  data: { actionName: "TASKS_LIST" },
} satisfies PlannerToolResult;

async function runSpawnTurn(options: {
  asyncHandoff?: boolean;
  result?: PlannerToolResult;
  alsoRead?: true;
  nested?: true;
  evaluate?: () => {
    decision: "FINISH";
    success: true;
    thought: string;
    messageToUser?: string;
  };
}) {
  const calls: string[] = [];
  const actions = [
    { name: "TASKS_SPAWN_AGENT", asyncHandoff: options.asyncHandoff ?? true },
    { name: "TASKS_LIST" },
  ] as Action[];
  const loop = {
    runtime: {
      actions,
      useModel: async (modelType: unknown) => {
        calls.push(String(modelType));
        if (calls.length === 1)
          return {
            text: "",
            toolCalls: [
              ...(options.alsoRead
                ? [
                    {
                      id: "list",
                      name: "TASKS_LIST",
                      arguments: { eliza_turn_scope: "more_work_pending" },
                    },
                  ]
                : []),
              ...plannerToolCall("TASKS_SPAWN_AGENT", {
                task: "Build a small demo page.",
                // An evaluated turn reaches the evaluator after the handoff.
                eliza_turn_scope: options.evaluate
                  ? "more_work_pending"
                  : "final",
              }).toolCalls,
            ],
          };
        if (calls.length === 2)
          // The forced no-tools synthesis pass.
          return JSON.stringify({
            toolCalls: [],
            messageToUser: SYNTHESIZED,
            completed: true,
          });
        // Last-resort rescue: nothing usable comes back.
        return "";
      },
    } as never,
    // No tool event: a tool that discovery loads mid-turn never gets one.
    context: { id: "handoff-turn", events: [] },
  };
  const result = options.nested
    ? await runSubPlanner({
        ...loop,
        action: {
          name: "TASKS",
          subActions: [{ name: "TASKS_SPAWN_AGENT", asyncHandoff: true }],
        } as never,
        ctx: { message: {}, userRoles: ["OWNER"] } as never,
        execute: async () => options.result ?? spawnResult,
        ...(options.evaluate ? { evaluate: options.evaluate } : {}),
      })
    : await runPlannerLoop({
        deferInternalReplyRecoveryToCaller: true,
        ...loop,
        tools: ["TASKS_SPAWN_AGENT", "TASKS_LIST"].map((name) => ({
          name,
          description: name,
          parameters: { type: "object", properties: {} },
        })),
        // A turn with more than one tool is evaluated; it finishes without a reply.
        evaluate: () => ({
          decision: "FINISH" as const,
          success: true,
          thought: "",
        }),
        executeToolCall: async (toolCall) =>
          toolCall.name === "TASKS_LIST"
            ? readResult
            : (options.result ?? spawnResult),
      });
  return { result, calls };
}

describe("accepted async handoff in the planner loop", () => {
  it("forces no synthesis once the handoff is accepted", async () => {
    const { result, calls } = await runSpawnTurn({});
    // The planner call only: no forced synthesis and no rescue.
    expect(calls).toHaveLength(1);
    expect(result.finalMessage).toBeUndefined();
    expect(result.replyRecoveryRequired).toBeUndefined();
  });

  it.each([
    ["the action is not an async handoff", { asyncHandoff: false }],
    [
      "the handoff has no applied receipt",
      { result: { ...spawnResult, effectReceipts: [] } },
    ],
    ["another tool ran beside the handoff", { alsoRead: true as const }],
  ])("keeps the synthesis path when %s", async (_label, options) => {
    const { result, calls } = await runSpawnTurn(options);
    expect(calls.length).toBeGreaterThan(1);
    expect(result.finalMessage).toBe(SYNTHESIZED);
  });

  it("forces no synthesis for a handoff a nested sub-planner ran", async () => {
    const { result, calls } = await runSpawnTurn({ nested: true });
    expect(calls).toHaveLength(1);
    expect(result.finalMessage).toBeUndefined();
  });

  it("leaves no unusable evaluator text on a nested handoff's umbrella result", async () => {
    const evaluate = vi.fn(() => ({
      decision: "FINISH" as const,
      success: true as const,
      thought: "",
      messageToUser: HANDLED_STEP_FALLBACK_MESSAGE,
    }));
    const { result } = await runSpawnTurn({
      nested: true,
      evaluate,
      // A handoff that leaves the chain open is evaluated.
      result: { ...spawnResult, continueChain: undefined },
    });
    expect(evaluate).toHaveBeenCalled();
    expect(
      subPlannerResultToPlannerToolResult(result).userFacingText,
    ).toBeUndefined();
  });
});
