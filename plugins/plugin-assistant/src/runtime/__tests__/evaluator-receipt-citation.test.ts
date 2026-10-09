/** Receipt citations survive an ID the diagnostic redactor masks as credential-shaped. */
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
import { CREDENTIAL_SHAPED_RECEIPT_ID as receiptId } from "./receipts";

const redactText = composeToolDiagnosticRedactor({
  redactSecrets: (text) => text,
});
const masked = redactText(receiptId);

function cancelReceipt(id: string, resourceId: string): EffectReceipt {
  return {
    receiptId: id,
    operation: "lifeops.definition.update",
    resource: {
      kind: "lifeops.definition",
      id: resourceId,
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
}

const fern = cancelReceipt(receiptId, "fern");

async function evaluateCancel(
  receipts: EffectReceipt[],
  cite: (shownReceiptIds: string[]) => string,
) {
  const steps: PlannerStep[] = [
    {
      iteration: 1,
      toolCall: {
        id: "cancel",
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
        // A first-round verdict citing what the evaluator was shown.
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
          messageToUser: "Cancelled the water the fern reminder.",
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
    // Neither the masked form nor the credential-shaped ID reaches the model.
    expect(wire).not.toContain(masked);
    expect(wire).not.toContain(receiptId);
  });

  it("resolves the masked display copied from the result", async () => {
    const { output } = await evaluateCancel([fern], () => masked);
    expect(output).toMatchObject({
      decision: "FINISH",
      effectReceiptIds: [receiptId],
    });
  });

  it("keeps an ambiguous masked display unresolved while each alias binds its own receipt", async () => {
    // Same masked display: the mask keeps only the ends of the matched span.
    const sibling = cancelReceipt(
      receiptId.replace(":aaaaaaaa-", ":11111111-"),
      "moss",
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
        context: { id: "fern-cancel", events: [] },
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
                target: "water the fern",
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
              text: "Cancelled the fern reminder.",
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
      expect(plans).toBe(kind === "released" ? 3 : 2);
      expect(result.evaluator).toMatchObject({
        decision: "FINISH",
        effectReceiptIds: [receiptId],
        plannerReply: { effectReceiptIds: [receiptId] },
      });
    },
  );
});
