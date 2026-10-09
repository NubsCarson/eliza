/** Receipt citations survive an ID the diagnostic redactor masks as credential-shaped. */
import type {
  EffectReceipt,
  JsonValue,
  PlannerStep,
  PlannerTrajectory,
} from "@elizaos/core";
import { composeToolDiagnosticRedactor } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runEvaluator } from "../evaluator";
import { runPlannerLoop } from "../planner-loop";
import { trajectoryStepsToMessages } from "../planner-rendering";

/** An all-digit UUID tail joined to a UUID reads as a credential to the diagnostic redactor. */
const receiptId =
  "OWNER_LIFE:lifeops.owner.update:00000000-0000-4000-8000-123456789012:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const redactText = composeToolDiagnosticRedactor({
  redactSecrets: (text) => text,
});
const masked = redactText(receiptId);

const cancelled: EffectReceipt = {
  receiptId,
  operation: "lifeops.definition.update",
  resource: {
    kind: "lifeops.definition",
    id: "reminder-1",
    version: "2026-01-01T00:00:00.000Z",
  },
  artifacts: [],
  idempotency: { key: null, replayed: false },
  observedAt: "2026-01-01T00:00:00.000Z",
  outcome: "applied",
  commit: {
    kind: "durable",
    id: "commit-1",
    committedAt: "2026-01-01T00:00:00.000Z",
  },
};

async function evaluateCancel() {
  const steps: PlannerStep[] = [
    {
      iteration: 1,
      toolCall: {
        id: "cancel",
        name: "OWNER_REMINDERS_CANCEL",
        params: { target: "sample reminder", details: {} },
      },
      result: {
        success: true,
        transcriptVisibility: "internal",
        effectReceipts: [cancelled],
        data: { definition: { title: "sample reminder", status: "archived" } },
        turnComplete: false,
        modelReplyRequired: true,
      },
    },
  ];
  const trajectory: PlannerTrajectory = {
    context: { id: "reminder-cancel", events: [] },
    steps,
    archivedSteps: [],
    plannedQueue: [],
    evaluatorOutputs: [],
    codingMode: false,
    // Built exactly as the planner loop appends tool steps.
    modelHistory: trajectoryStepsToMessages(steps, { redactText }),
  };
  let wire = "";
  const output = await runEvaluator({
    runtime: {
      redactSecrets: (text) => text,
      useModel: async (_type, input) => {
        wire = JSON.stringify(input.messages);
        const state = String(input.messages?.at(-1)?.content);
        const shown = JSON.parse(
          state.match(/^Committed effect receipt IDs: (.*)$/m)?.[1] ?? "[]",
        ) as string[];
        expect(shown).toHaveLength(1);
        // A first-round verdict citing what the evaluator was shown.
        return JSON.stringify({
          thought: "step:1 cancelled the sample reminder.",
          success: true,
          decision: "FINISH",
          requestFullyCovered: true,
          outcomeCoverage: [
            {
              intentId: "intent:1",
              status: "completed",
              evidenceStepIds: ["step:1"],
            },
          ],
          messageToUser: "Cancelled the sample reminder.",
          replyEffectStatus: "applied",
          effectReceiptIds: [shown[0]],
        });
      },
    },
    context: trajectory.context,
    trajectory,
  });
  return { output, wire };
}

describe("receipt citations survive credential-shaped receipt IDs", () => {
  it("lists the committed receipt losslessly and finishes on the shown ID", async () => {
    const { output, wire } = await evaluateCancel();
    expect(output).toMatchObject({
      decision: "FINISH",
      success: true,
      effectReceiptIds: [receiptId],
    });
    // Neither the masked form nor the credential-shaped ID reaches the model.
    expect(wire).not.toContain(masked);
    expect(wire).not.toContain(receiptId);
  });

  it.each(["released", "terminal"])(
    "binds the planner's %s REPLY citation to the exact receipt",
    async (kind) => {
      let plans = 0;
      const call = (
        id: string,
        name: string,
        args: Record<string, JsonValue>,
      ) => ({
        text: "",
        toolCalls: [{ id, name, arguments: args }],
      });
      const result = await runPlannerLoop({
        context: { id: "reminder-cancel", events: [] },
        tools: [
          { name: "OWNER_REMINDERS_CANCEL" },
          { name: "OWNER_REMINDERS" },
        ],
        runtime: {
          redactSecrets: (text) => text,
          useModel: async (_type, params) => {
            plans++;
            const pending = { eliza_turn_scope: "more_work_pending" };
            if (plans === 1)
              return call("cancel", "OWNER_REMINDERS_CANCEL", {
                target: "sample reminder",
                ...pending,
              });
            // The terminal REPLY follows the committed cancel with no verdict.
            if (plans === 2 && kind === "released")
              return call("list", "OWNER_REMINDERS", {
                action: "list",
                ...pending,
              });
            const input = JSON.stringify(params.messages);
            expect(input).not.toContain(masked);
            return call("reply", "REPLY", {
              text: "Cancelled the sample reminder.",
              effectReceiptIds:
                input.match(/receipt:[0-9a-f]{16}/)?.slice(0, 1) ?? [],
              eliza_turn_scope: "final",
            });
          },
        },
        executeToolCall: async (toolCall) => ({
          success: true,
          transcriptVisibility: "internal" as const,
          modelReplyRequired: true,
          ...(toolCall.name === "OWNER_REMINDERS_CANCEL"
            ? { effectReceipts: [cancelled] }
            : { data: { reminders: [] } }),
        }),
        // Verified, but the reply waits for the planner's final declaration;
        // the rejected verdict's receipt also reaches the planner as feedback.
        evaluate: async () => ({
          thought: "The cancel is committed.",
          decision: "FINISH" as const,
          success: true,
          messageToUser: "",
          effectReceiptIds: [receiptId],
        }),
      });
      expect(plans).toBe(kind === "released" ? 3 : 2);
      expect(result.evaluator).toMatchObject({
        decision: "FINISH",
        effectReceiptIds: [receiptId],
        plannerReply: { effectReceiptIds: [receiptId] },
      });
    },
  );
});
