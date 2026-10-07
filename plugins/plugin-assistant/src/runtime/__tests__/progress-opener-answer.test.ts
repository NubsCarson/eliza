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
