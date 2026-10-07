/**
 * Live 2026-10-07 (step-1791372774381-joasgc): TASKS_SPAWN_AGENT was accepted
 * at +16.2 s, then a forced synthesis, a rescue, the host's reply recovery and
 * a 43K-token grounding review (into a 429) delivered the ack at +25.5 s.
 * Stage 1 had already drafted the acknowledgement the handoff action held.
 */
import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "../../services/message/egress-policy";
import { runPlannerLoop } from "../planner-loop";

const DRAFT =
  "on it. popping some bubbles at https://nubilio.org/apps/bubble-pop, will ping you when it's up.";
const SYNTHESIZED =
  "Started the bubble pop build in the background; the link follows when it is live.";

const acceptedReceipt = {
  receiptId: "spawn-receipt",
  operation: "agent-orchestrator.tasks.spawn_agent",
  resource: { kind: "acp.session", id: "session-1" },
  artifacts: [],
  idempotency: { key: null, replayed: false },
  observedAt: "2026-10-07T11:33:10.675Z",
  outcome: "applied" as const,
  commit: {
    kind: "provider_accepted" as const,
    id: "session-1",
    committedAt: "2026-10-07T11:33:10.675Z",
  },
};

const spawnResult = {
  success: true,
  text: 'Spawned coding sub-agent "bubble pop toy web app" (claude). It is working asynchronously — its result is not available yet and will arrive as a follow-up message.',
  effectReceipts: [acceptedReceipt],
  data: { actionName: "TASKS_SPAWN_AGENT" },
  continueChain: false,
};

async function runSpawnTurn(options: {
  asyncHandoff?: boolean;
  replyEffectStatus?: string;
  draft?: string;
  result?: object;
}) {
  const calls: string[] = [];
  const result = await runPlannerLoop({
    deferInternalReplyRecoveryToCaller: true,
    runtime: {
      useModel: async (modelType: unknown) => {
        calls.push(String(modelType));
        if (calls.length === 1)
          return {
            text: "",
            toolCalls: [
              {
                id: "spawn",
                name: "TASKS_SPAWN_AGENT",
                arguments: {
                  task: "Build a tiny bubble pop toy.",
                  eliza_turn_scope: "final",
                },
              },
            ],
          };
        // The forced no-tools synthesis pass.
        return JSON.stringify({
          toolCalls: [],
          messageToUser: SYNTHESIZED,
          completed: true,
        });
      },
    },
    context: {
      id: "bubble-pop",
      events: [
        {
          id: "tool:TASKS_SPAWN_AGENT",
          type: "tool",
          source: "message-service",
          tool: {
            name: "TASKS_SPAWN_AGENT",
            action: {
              name: "TASKS_SPAWN_AGENT",
              description: "Spawn a coding sub-agent.",
              asyncHandoff: options.asyncHandoff ?? true,
            },
          },
        },
        {
          id: "message-handler:1",
          type: "message_handler",
          source: "message-service",
          metadata: {
            processMessage: "RESPOND",
            undeliveredDraft: {
              replyText: options.draft ?? DRAFT,
              instruction: "This Stage-1 draft was not delivered.",
            },
            plan: {
              contexts: ["general"],
              replyEffectStatus: options.replyEffectStatus ?? "pending",
              intents: ["build the bubble pop toy"],
              candidateActions: ["TASKS"],
              reply: "",
            },
          },
        },
      ],
    } as never,
    tools: [
      {
        name: "TASKS_SPAWN_AGENT",
        description: "Spawn a coding sub-agent.",
        parameters: { type: "object", properties: {} },
      },
    ],
    executeToolCall: async () => options.result ?? spawnResult,
  });
  return { result, calls };
}

describe("held async handoff acknowledgement", () => {
  it("delivers Stage 1's held ack once the handoff is accepted", async () => {
    const { result, calls } = await runSpawnTurn({});
    expect(result.finalMessage).toBe(DRAFT);
    // The planner call only: no forced synthesis and no rescue.
    expect(calls).toHaveLength(1);
    expect(result.replyRecoveryRequired).toBeUndefined();
    // The host's egress admits it, so no reply recovery or grounding review runs.
    expect(
      evaluatePlannedReplyEgress({
        reply: DRAFT,
        request:
          "can u build me a tiny bubble pop toy, put it at nubilio.org/apps/bubble-pop",
        actionResults: [spawnResult as never],
        actions: [],
      }).verdict,
    ).toBe("allow");
  });

  it.each([
    ["the tool is not an async handoff", { asyncHandoff: false }],
    ["the draft was for applied work", { replyEffectStatus: "applied" }],
    [
      "the draft is not a progress acknowledgement",
      { draft: "The bubble pop page is a field of clickable bubbles." },
    ],
    [
      "the handoff has no applied receipt",
      { result: { ...spawnResult, effectReceipts: [] } },
    ],
  ])("keeps the synthesis path when %s", async (_label, options) => {
    const { result, calls } = await runSpawnTurn(options);
    expect(calls.length).toBeGreaterThan(1);
    expect(result.finalMessage).toBe(SYNTHESIZED);
  });
});
