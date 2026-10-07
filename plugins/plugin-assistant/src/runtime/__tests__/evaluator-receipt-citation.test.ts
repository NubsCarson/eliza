/**
 * Replays the live 2026-10-07 12:07Z "cancel the fern one" turn. The cancel
 * committed an applied receipt whose ID joins an all-digit UUID tail and a
 * UUID (`…412195019691:be8f8ff5-…`), the shape of a `<bot id>:<token>`
 * credential. The redactor masked it in the tool result and the decision state
 * dropped it, so every evaluator FINISH citing the visible ID was rejected
 * with "without committed receipt evidence" until planner exhaustion.
 */
import type {
  EffectReceipt,
  JsonValue,
  PlannerStep,
  PlannerTrajectory,
} from "@elizaos/core";
import { composeToolDiagnosticRedactor } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { runEvaluator } from "../evaluator";
import { runPlannerLoop } from "../planner-loop";
import { trajectoryStepsToMessages } from "../planner-rendering";
import {
  resolveReceiptCitations,
  withReceiptCitationIds,
} from "../receipt-citations";

const receiptId =
  "OWNER_LIFE:lifeops.owner.update:a5dc7142-f79c-426d-8c3c-412195019691:be8f8ff5-16e0-449c-807f-81892d629e05";
const masked =
  "OWNER_LIFE:lifeops.owner.update:a5dc7142-f79c-426d-8c3c-412195…9e05";
const redactText = composeToolDiagnosticRedactor({
  redactSecrets: (text) => text,
});

function cancelReceipt(id: string, resourceId: string): EffectReceipt {
  return {
    receiptId: id,
    operation: "lifeops.definition.update",
    resource: {
      kind: "lifeops.definition",
      id: resourceId,
      version: "2026-10-07T12:07:18.450Z",
    },
    artifacts: [],
    idempotency: { key: null, replayed: false },
    observedAt: "2026-10-07T12:07:18.477Z",
    outcome: "applied",
    commit: {
      kind: "durable",
      id: "ca6632de-c5cc-4b68-9d7d-83f456e61bee",
      committedAt: "2026-10-07T12:07:18.477Z",
    },
  };
}

const fern = cancelReceipt(receiptId, "be8f8ff5-16e0-449c-807f-81892d629e05");

async function evaluateCancel(
  receipts: EffectReceipt[],
  cite: (shownReceiptIds: string[]) => string,
) {
  const steps: PlannerStep[] = [
    {
      iteration: 1,
      toolCall: {
        id: "a56c7bb1c",
        name: "OWNER_REMINDERS_CANCEL",
        params: { target: "water the fern", details: {} },
      },
      result: {
        success: true,
        transcriptVisibility: "internal",
        effectReceipts: receipts,
        data: { definition: { title: "water the fern", status: "archived" } },
        turnComplete: false,
        modelReplyRequired: true,
      },
    },
  ];
  const trajectory: PlannerTrajectory = {
    context: { id: "fern-cancel", events: [] },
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
        // The live evaluator's first-round verdict, citing what it was shown.
        return JSON.stringify({
          thought: "step:1 cancelled the water the fern reminder.",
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
          messageToUser:
            "cancelled the water the fern reminder — no 8:52 ping coming.",
          replyEffectStatus: "applied",
          effectReceiptIds: [cite(shown)],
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
    const { output, wire } = await evaluateCancel([fern], (shown) => {
      expect(shown).toHaveLength(1);
      return shown[0];
    });
    expect(output).toMatchObject({
      decision: "FINISH",
      success: true,
      effectReceiptIds: [receiptId],
    });
    // Neither the masked form nor the credential-shaped span reaches the model.
    expect(wire).not.toContain("…9e05");
    expect(wire).not.toContain("412195019691:be8f8ff5");
  });

  it("resolves the masked display the live models copied from the result", async () => {
    const { output } = await evaluateCancel([fern], () => masked);
    expect(output).toMatchObject({
      decision: "FINISH",
      effectReceiptIds: [receiptId],
    });
  });

  it("keeps an ambiguous masked display unresolved while each alias binds its own receipt", async () => {
    const sibling = cancelReceipt(
      "OWNER_LIFE:lifeops.owner.update:a5dc7142-f79c-426d-8c3c-412195019691:11111111-16e0-449c-807f-81892d629e05",
      "11111111-16e0-449c-807f-81892d629e05",
    );
    expect(redactText(sibling.receiptId)).toBe(masked);
    const ambiguous = await evaluateCancel([fern, sibling], () => masked);
    expect(ambiguous.output.decision).toBe("CONTINUE");
    expect(ambiguous.output.thought).toContain(
      "without committed receipt evidence",
    );
    for (const [index, expected] of [fern, sibling].entries()) {
      const { output } = await evaluateCancel(
        [fern, sibling],
        (shown) => shown[index],
      );
      expect(output.effectReceiptIds).toEqual([expected.receiptId]);
    }
  });

  it("leaves exact, unknown and redaction-stable IDs unchanged", () => {
    const plain = cancelReceipt("note-proof", "picnic");
    expect(
      resolveReceiptCitations(
        ["note-proof", receiptId, "invented"],
        [plain, fern],
        redactText,
      ),
    ).toEqual(["note-proof", receiptId, "invented"]);
    const result = { success: true, effectReceipts: [plain] };
    expect(withReceiptCitationIds(result, redactText)).toBe(result);
  });

  it("binds the planner's released REPLY citation to the exact receipt", async () => {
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
      context: { id: "fern-cancel", events: [] },
      tools: [{ name: "OWNER_REMINDERS_CANCEL" }, { name: "OWNER_REMINDERS" }],
      runtime: {
        redactSecrets: (text) => text,
        useModel: async (_type, params) => {
          plans++;
          const pending = { eliza_turn_scope: "more_work_pending" };
          if (plans === 1)
            return call("a56c7bb1c", "OWNER_REMINDERS_CANCEL", {
              target: "water the fern",
              ...pending,
            });
          if (plans === 2)
            return call("list", "OWNER_REMINDERS", {
              action: "list",
              ...pending,
            });
          const input = JSON.stringify(params.messages);
          expect(input).not.toContain("…9e05");
          return call("af7dbcad0", "REPLY", {
            text: "cancelled the fern one. you're good.",
            effectReceiptIds:
              input.match(/receipt:[0-9a-f]{16}/)?.slice(0, 1) ?? [],
            eliza_turn_scope: "final",
          });
        },
      },
      executeToolCall: vi.fn(async (toolCall) => ({
        success: true,
        transcriptVisibility: "internal" as const,
        modelReplyRequired: true,
        ...(toolCall.name === "OWNER_REMINDERS_CANCEL"
          ? { effectReceipts: [fern] }
          : { data: { reminders: [] } }),
      })),
      // Verified, but the reply waits for the planner's final declaration;
      // the rejected verdict's receipt also reaches the planner as feedback.
      evaluate: vi.fn(async () => ({
        thought: "The cancel is committed.",
        decision: "FINISH" as const,
        success: true,
        messageToUser: "",
        effectReceiptIds: [receiptId],
      })),
    });
    expect(plans).toBe(3);
    expect(result.evaluator).toMatchObject({
      decision: "FINISH",
      effectReceiptIds: [receiptId],
      plannerReply: { effectReceiptIds: [receiptId] },
    });
  });
});
