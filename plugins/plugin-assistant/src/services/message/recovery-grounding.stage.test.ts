/**
 * Reply-recovery model calls (the planner's rescue synthesis, the egress
 * rewrite and its grounding review) ran outside every recorded stage, so only
 * [InferenceTiming] showed them (live 2026-10-07, step-1791393701819-vx66yx:
 * three TEXT_SMALL calls, 7.5 s, no stage). Each is now a replyRecovery stage.
 */
import {
  type IAgentRuntime,
  parseTrajectorySemanticStage,
  type RecordedStage,
  recordedStageToSemanticStage,
  runWithTrajectoryContext,
  type TrajectoryRecorder,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../../runtime/planner-loop";
import { resolvePlannedReplyEgress } from "./egress-policy.ts";
import { reviewRecoveredReply } from "./recovery-grounding.ts";

function runtimeWithStepLog(stages: RecordedStage[]) {
  return {
    useModel: async () =>
      JSON.stringify({
        grounded: true,
        completedChangeClaim: false,
        reason: "ok",
      }),
    getService: (name: string) =>
      name === "trajectories"
        ? {
            logSemanticStage: ({ stage }: { stage: RecordedStage }) =>
              stages.push(stage),
          }
        : null,
    reportError: () => undefined,
  } as unknown as IAgentRuntime;
}

describe("reply-recovery trajectory stages", () => {
  it("records the grounding review on the turn's trajectory step", async () => {
    const stages: RecordedStage[] = [];
    await runWithTrajectoryContext({ trajectoryStepId: "step-review" }, () =>
      reviewRecoveredReply({
        runtime: runtimeWithStepLog(stages),
        reply: "couldn't confirm the reminder.",
        evidenceJson: "{}",
        effectReceiptIds: [],
        allowFullContextRequest: false,
      }),
    );
    expect(stages).toHaveLength(1);
    expect(stages[0]).toMatchObject({
      kind: "replyRecovery",
      model: { modelType: "TEXT_SMALL" },
    });
    expect(stages[0]?.model?.response).toContain('"grounded":true');
    // The transport contract accepts the new kind.
    const stage = stages[0] as RecordedStage;
    expect(
      parseTrajectorySemanticStage(recordedStageToSemanticStage(stage)).kind,
    ).toBe("replyRecovery");
  });

  it("records the egress rewrite and its review", async () => {
    const stages: RecordedStage[] = [];
    const runtime = {
      ...runtimeWithStepLog(stages),
      agentId: "00000000-0000-0000-0000-000000000001",
      character: { name: "Eliza", bio: "" },
      actions: [],
      getSetting: () => undefined,
      logger: { debug: () => undefined, warn: () => undefined },
      useModel: async (_model: string, params: { prompt: string }) =>
        JSON.stringify(
          params.prompt.startsWith("Review recovered reply grounding.")
            ? { grounded: true, completedChangeClaim: false, reason: "ok" }
            : {
                response: "i couldn't confirm that reminder from here.",
                effectReceiptIds: [],
              },
        ),
    } as unknown as IAgentRuntime;
    const recovered = await runWithTrajectoryContext(
      { trajectoryStepId: "step-rewrite" },
      () =>
        resolvePlannedReplyEgress({
          runtime,
          message: {
            id: "00000000-0000-0000-0000-000000000010",
            entityId: "00000000-0000-0000-0000-000000000002",
            roomId: "00000000-0000-0000-0000-000000000003",
            content: { text: "cancel the electric reminder", source: "test" },
          },
          reply: "the electric reminder won't go off. nothing to cancel.",
          actionResults: [],
        }),
    );
    expect(recovered.text).toBe("i couldn't confirm that reminder from here.");
    expect(stages.map((stage) => stage.stageId)).toEqual([
      expect.stringMatching(/^stage-reply-recovery-tracked_item_state-/),
      expect.stringMatching(/^stage-reply-recovery-review-/),
    ]);
    expect(stages.every((stage) => stage.kind === "replyRecovery")).toBe(true);
  });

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
});
