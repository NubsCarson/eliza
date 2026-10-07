/**
 * Live 2026-10-07 (step-1791372774381-joasgc): after TASKS_SPAWN_AGENT
 * succeeded, the synthesized acknowledgement was discarded only because it
 * opened with "on it", and the turn reached the reply gate with zero
 * deliveries, then paid a recovery call into a 429.
 */
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";

const ACK =
  "on it. kicked off the bubble pop build at https://nubilio.org/apps/bubble-pop — page of bubbles, click to pop with a little sound. will ping you when it's live.";

async function runSpawnTurn(synthesized: string) {
  const calls: string[] = [];
  const result = await runPlannerLoop({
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
        if (calls.length === 2)
          // The forced no-tools synthesis pass.
          return JSON.stringify({
            thought: "Spawned the build; no live URL is confirmed yet.",
            toolCalls: [],
            messageToUser: synthesized,
            completed: true,
          });
        // Last-resort rescue: nothing usable comes back.
        return "";
      },
    },
    context: {
      id: "bubble-pop",
      events: [
        {
          id: "stage1",
          type: "message_handler",
          source: "message-service",
          metadata: {
            plan: {
              contexts: ["tasks"],
              intents: ["build a bubble pop toy"],
              candidateActions: ["TASKS_SPAWN_AGENT"],
            },
          },
        },
      ],
    },
    tools: [
      {
        name: "TASKS_SPAWN_AGENT",
        description: "Spawn a coding sub-agent.",
        parameters: { type: "object", properties: {} },
      },
    ],
    executeToolCall: async () => ({
      success: true,
      text: 'Spawned coding sub-agent "bubble pop toy web app". It is working asynchronously — its result is not available yet and will arrive as a follow-up message.',
    }),
    // The evaluator approved the spawn but only acknowledged it.
    evaluate: async () => ({
      success: true,
      decision: "FINISH",
      thought: "Spawned.",
      messageToUser: "on it.",
    }),
  });
  return { result, calls };
}

describe("progress-opener reply gate", () => {
  it("keeps a reply that continues past its opener", async () => {
    const { result, calls } = await runSpawnTurn(ACK);
    expect(result.finalMessage).toBe(ACK);
    // planner + one synthesis; no rescue call.
    expect(calls).toHaveLength(2);
  });

  it("still discards a bare acknowledgement", async () => {
    const { result, calls } = await runSpawnTurn("on it, one sec.");
    expect(result.finalMessage).not.toBe("on it, one sec.");
    expect(calls).toHaveLength(3);
  });
});

// Reviewer residual: the loosened opener gate admits a long, progress-only
// Stage-1 draft. Stage 1 marked it pending, so it promises work, not an answer.
describe("pending Stage-1 draft", () => {
  const PROGRESS =
    "on it. pulling your calendar for thursday and checking the theo call now, hang tight";
  const context = {
    id: "theo-thursday",
    events: [
      {
        id: "stage1",
        type: "message_handler" as const,
        source: "message-service",
        metadata: {
          plan: {
            contexts: ["calendar"],
            intents: ["check the theo call on thursday"],
            replyEffectStatus: "pending",
            reply: PROGRESS,
          },
        },
      },
    ],
  };
  const replyWith = (text: string) => ({
    text: "",
    toolCalls: [
      {
        id: "reply",
        name: "REPLY",
        arguments: { text, eliza_turn_scope: "final" },
      },
    ],
  });

  it("does not ship as the answer of a surface with no capability", async () => {
    let calls = 0;
    const result = await runPlannerLoop({
      runtime: {
        useModel: async () => {
          calls++;
          return replyWith("i can't reach your calendar from here.");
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
    expect(calls).toBeGreaterThan(0);
    expect(result.finalMessage).not.toBe(PROGRESS);
  });

  it("does not ship when the required tool never ran", async () => {
    const outcome = await runPlannerLoop({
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
    }).then(
      (result) => result.finalMessage,
      (error: unknown) => error,
    );
    expect(outcome).not.toBe(PROGRESS);
  });
});
