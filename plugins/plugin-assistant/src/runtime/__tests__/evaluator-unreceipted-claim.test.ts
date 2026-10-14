/** A FINISH may not approve a completed-write claim that no committed receipt backs. */
import { type EffectReceipt, ModelType, type PlannerStep } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runEvaluator } from "../evaluator";
import { runPlannerLoop } from "../planner-loop";
import { plannerToolCall, stageOneEvent } from "./planner-fixtures";

const SAVED_CLAIM = "saved — test pottery class tomorrow, 3–4pm.";
const ADDED = "test pottery class added for tomorrow.";
const CREATE_INTENT =
  "Create calendar event: test pottery class tomorrow 3-4pm";

const created: EffectReceipt = {
  receiptId: "calendar-1",
  operation: "calendar.event.create",
  resource: { kind: "calendar.event", id: "event-1" },
  artifacts: [],
  idempotency: { key: "create-event-1", replayed: false },
  observedAt: "2026-01-01T00:00:00.000Z",
  outcome: "applied",
  commit: {
    kind: "durable",
    id: "event-1",
    committedAt: "2026-01-01T00:00:00.000Z",
  },
};

const createStep: PlannerStep = {
  iteration: 1,
  toolCall: { id: "create", name: "CALENDAR_CREATE_EVENT", params: {} },
  result: { success: true, effectReceipts: [created] },
};

const blocked = {
  thought: "",
  success: false,
  decision: "FINISH",
  requestFullyCovered: false,
  outcomeCoverage: [
    { intentId: "intent:1", status: "blocked", evidenceStepIds: [] },
  ],
  messageToUser: "",
  replyEffectStatus: "non_applied",
  effectReceiptIds: [],
};

describe("unreceipted completion claims at evaluator FINISH", () => {
  it.each([
    {
      name: "continues when a non_applied FINISH approves the planner's saved claim",
      intent: CREATE_INTENT,
      steps: [],
      terminal: SAVED_CLAIM,
      output: blocked,
      decision: "CONTINUE",
      messageToUser: undefined,
    },
    {
      name: "finishes with a non_applied clarification question",
      intent: CREATE_INTENT,
      steps: [],
      terminal: "which calendar should I put it on, work or personal?",
      output: {
        ...blocked,
        messageToUser: "which calendar should I put it on, work or personal?",
      },
      decision: "FINISH",
      messageToUser: "which calendar should I put it on, work or personal?",
    },
    {
      name: "finishes a read reply that shows a saved-at label",
      intent: "Read my latest note",
      steps: [],
      terminal: "Saved: Oct 13, 2026 10:00 AM\nbuy milk, eggs, bread",
      output: {
        ...blocked,
        success: true,
        requestFullyCovered: true,
        outcomeCoverage: [
          { intentId: "intent:1", status: "completed", evidenceStepIds: [] },
        ],
        replyEffectStatus: "none",
      },
      decision: "FINISH",
      messageToUser: undefined,
    },
    {
      name: "finishes a non_applied claim that cites its committed receipt",
      intent: CREATE_INTENT,
      steps: [createStep],
      terminal: SAVED_CLAIM,
      output: { ...blocked, effectReceiptIds: [created.receiptId] },
      decision: "FINISH",
      messageToUser: undefined,
    },
    {
      name: "continues an applied claim without a receipt",
      intent: CREATE_INTENT,
      steps: [],
      terminal: SAVED_CLAIM,
      output: {
        ...blocked,
        success: true,
        requestFullyCovered: true,
        outcomeCoverage: [
          { intentId: "intent:1", status: "completed", evidenceStepIds: [] },
        ],
        replyEffectStatus: "applied",
      },
      decision: "CONTINUE",
      messageToUser: undefined,
    },
  ])(
    "$name",
    async ({ intent, steps, terminal, output, decision, messageToUser }) => {
      const context = { id: "pottery", events: [] };
      const result = await runEvaluator({
        runtime: { useModel: async () => JSON.stringify(output) },
        context,
        trajectory: {
          context,
          outcomeIntents: [intent],
          steps: [
            ...steps,
            {
              iteration: steps.length + 1,
              terminalOnly: true,
              terminalMessage: terminal,
            },
          ],
          archivedSteps: [],
          plannedQueue: [],
          evaluatorOutputs: [],
        },
        plannerToolNames: ["CALENDAR_CREATE_EVENT", "DISCOVER_ACTIONS"],
      });
      expect(result.decision).toBe(decision);
      expect(result.messageToUser).toBe(messageToUser);
    },
  );

  it("runs the offered write instead of delivering the planner's claim", async () => {
    const executed: string[] = [];
    let plans = 0;
    let evaluations = 0;
    const result = await runPlannerLoop({
      context: {
        id: "pottery",
        events: [
          stageOneEvent({
            plan: {
              contexts: ["calendar"],
              intents: [CREATE_INTENT],
              replyEffectStatus: "pending",
            },
          }),
        ],
      },
      requireNonTerminalToolCall: true,
      tools: [
        {
          name: "CALENDAR_CREATE_EVENT",
          description: "Create a calendar event.",
          parameters: { type: "object", properties: {} },
        },
      ],
      runtime: {
        useModel: async (type) => {
          if (type === ModelType.RESPONSE_HANDLER) {
            const verdict: Record<string, unknown> =
              ++evaluations === 1
                ? blocked
                : {
                    thought: "",
                    success: true,
                    decision: "FINISH",
                    requestFullyCovered: true,
                    outcomeCoverage: [
                      {
                        intentId: "intent:1",
                        status: "completed",
                        evidenceStepIds: [],
                      },
                    ],
                    messageToUser: ADDED,
                    replyEffectStatus: "applied",
                    effectReceiptIds: [created.receiptId],
                  };
            return JSON.stringify(verdict);
          }
          return ++plans === 1
            ? plannerToolCall("REPLY", {
                text: SAVED_CLAIM,
                eliza_turn_scope: "final",
              })
            : plannerToolCall("CALENDAR_CREATE_EVENT", {
                title: "test pottery class",
                eliza_turn_scope: "final",
              });
        },
      },
      executeToolCall: async (toolCall) => {
        executed.push(toolCall.name);
        return { success: true, effectReceipts: [created] };
      },
    });
    expect(executed).toEqual(["CALENDAR_CREATE_EVENT"]);
    expect(result.finalMessage).toBe(ADDED);
  });
});
