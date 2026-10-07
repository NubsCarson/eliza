/** An accepted async handoff delivers Stage 1's held ack without synthesis, rescue or reply recovery. */
import {
  ChannelType,
  type IAgentRuntime,
  type Memory,
  ModelType,
  ResponseHandlerFieldRegistry,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS } from "../../runtime/builtin-field-evaluators";
import { runV5MessageRuntimeStage1 } from "./pipeline";

const id = (value: string) =>
  `00000000-0000-4000-8000-${value.padStart(12, "0")}` as UUID;

describe("accepted async handoff through the message pipeline", () => {
  it("delivers the held Stage-1 ack with one planner call", async () => {
    const draft =
      "on it. building the bubble pop page now, will ping you when it's live.";
    const state: State = { values: {}, data: {}, text: "" };
    const message: Memory = {
      id: id("1"),
      entityId: id("2"),
      agentId: id("3"),
      roomId: id("4"),
      content: {
        text: "build me a tiny bubble pop toy at example.test/apps/bubble-pop",
        source: "test",
        channelType: ChannelType.DM,
      },
    };
    const fields = new ResponseHandlerFieldRegistry();
    for (const field of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
      fields.register(field);
    const models: string[] = [];
    const receipt = {
      receiptId: "spawn-receipt",
      operation: "agent-orchestrator.tasks.spawn_agent",
      resource: { kind: "acp.session", id: "session-1" },
      artifacts: [],
      idempotency: { key: null, replayed: false },
      observedAt: "2026-10-07T11:33:10.675Z",
      outcome: "applied",
      commit: {
        kind: "provider_accepted",
        id: "session-1",
        committedAt: "2026-10-07T11:33:10.675Z",
      },
    };
    const runtime = {
      agentId: id("3"),
      character: { name: "Test Agent", system: "Be concise.", bio: "Test." },
      actions: [
        {
          name: "BUILD_SPAWN",
          description: "Delegate a coding build to a background sub-agent.",
          contexts: ["general"],
          asyncHandoff: true,
          suppressEarlyReply: true,
          parameters: [{ name: "task", schema: { type: "string" } }],
          validate: async () => true,
          handler: vi.fn(async () => ({
            success: true,
            text: "Spawned a coding sub-agent. Its result arrives later as a follow-up message.",
            effectReceipts: [receipt],
            data: { actionName: "BUILD_SPAWN" },
            continueChain: false,
          })),
        },
      ],
      providers: [],
      getService: vi.fn(() => null),
      getRoom: vi.fn(async () => ({
        id: message.roomId,
        agentId: id("3"),
        type: ChannelType.DM,
        source: "test",
      })),
      getWorld: vi.fn(async () => null),
      getModelRegistrations: vi.fn(() => []),
      composeState: vi.fn(async () => structuredClone(state)),
      runActionsByMode: vi.fn(async () => undefined),
      emitEvent: vi.fn(async () => undefined),
      reportError: vi.fn(),
      getSetting: vi.fn(),
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        trace: vi.fn(),
      },
      responseHandlerFieldRegistry: fields,
      responseHandlerFieldEvaluators: fields.list(),
      responseHandlerEvaluators: [],
      useModel: vi.fn(async (type: string) => {
        models.push(type);
        if (type === ModelType.RESPONSE_HANDLER && models.length === 1)
          return {
            text: "",
            toolCalls: [
              {
                id: "handle",
                name: "HANDLE_RESPONSE",
                arguments: {
                  shouldRespond: "RESPOND",
                  contexts: ["general"],
                  intents: ["build the bubble pop toy"],
                  candidateActionNames: ["BUILD_SPAWN"],
                  contextRequests: [],
                  replyText: draft,
                  replyEffectStatus: "pending",
                  facts: [],
                  relationships: [],
                  addressedTo: [],
                  emotion: "none",
                },
              },
            ],
          };
        if (type !== ModelType.ACTION_PLANNER)
          throw new Error(`Unexpected model ${type}`);
        return {
          text: "",
          toolCalls: [
            {
              id: "spawn",
              name: "BUILD_SPAWN",
              arguments: {
                task: "Build a bubble pop toy.",
                eliza_turn_scope: "final",
              },
            },
          ],
        };
      }),
    } as unknown as IAgentRuntime;
    const result = await runV5MessageRuntimeStage1({
      runtime,
      message,
      state,
      responseId: id("5"),
    });
    expect(result.kind).toBe("planned_reply");
    const delivered =
      result.kind === "planned_reply"
        ? result.result.responseContent?.text
        : undefined;
    expect(delivered).toBe(draft);
    // Stage 1 and one planner call; no synthesis, rescue, recovery or review.
    expect(models).toEqual([
      ModelType.RESPONSE_HANDLER,
      ModelType.ACTION_PLANNER,
    ]);
  });
});
