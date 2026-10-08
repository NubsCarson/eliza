/** The egress rewrite and its grounding review are recorded as replyRecovery stages on the turn's trajectory step. */
import {
  type IAgentRuntime,
  parseTrajectorySemanticStage,
  type RecordedStage,
  recordedStageToSemanticStage,
  runWithTrajectoryContext,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { resolvePlannedReplyEgress } from "./egress-policy.ts";
import { reviewRecoveredReply } from "./recovery-grounding.ts";

const approved = JSON.stringify({
  grounded: true,
  completedChangeClaim: false,
  reason: "ok",
});

function runtimeWithStepLog(stages: RecordedStage[]) {
  return {
    useModel: async () => approved,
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
    const rewritten = "i couldn't confirm that reminder from here.";
    const runtime = {
      ...runtimeWithStepLog(stages),
      agentId: "00000000-0000-0000-0000-000000000001",
      character: { name: "Agent", bio: "" },
      actions: [],
      getSetting: () => undefined,
      logger: { debug: () => undefined, warn: () => undefined },
      // The rewrite, then its review.
      useModel: vi
        .fn()
        .mockResolvedValueOnce(
          JSON.stringify({ response: rewritten, effectReceiptIds: [] }),
        )
        .mockResolvedValueOnce(approved),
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
            content: { text: "cancel the bill reminder", source: "test" },
          },
          reply:
            "the bill reminder won't go off, so there is nothing to cancel.",
          actionResults: [],
        }),
    );
    expect(recovered.text).toBe(rewritten);
    expect(stages).toHaveLength(2);
    expect(stages.every((stage) => stage.kind === "replyRecovery")).toBe(true);
  });
});
