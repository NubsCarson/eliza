/** An accepted async handoff delivers Stage 1's held ack without synthesis, rescue or reply recovery. */
import { ChannelType, ModelType } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";
import { ACCEPTED_SPAWN_RECEIPT } from "../../runtime/__tests__/planner-fixtures";

const spawnHandler = () =>
  vi.fn(async () => ({
    success: true,
    text: "Spawned a coding sub-agent. Its result arrives later as a follow-up message.",
    effectReceipts: [ACCEPTED_SPAWN_RECEIPT],
    data: { actionName: "BUILD_SPAWN" },
    continueChain: false,
  }));

const spawnAction = {
  name: "BUILD_SPAWN",
  description: "Delegate a coding build to a background sub-agent.",
  contexts: ["general"],
  asyncHandoff: true,
  suppressEarlyReply: true,
  parameters: [{ name: "task", schema: { type: "string" } }],
  validate: async () => true,
};

function plannerCall(name: string, args: Record<string, unknown>) {
  return {
    text: "",
    toolCalls: [{ id: name.toLowerCase(), name, arguments: args }],
  };
}

async function runHandoffTurn(options: {
  draft: string;
  candidate: string;
  plannerCalls: unknown[];
  actions: unknown[];
}) {
  const runtime = makeRuntime([
    stage1Response({
      contexts: ["general"],
      intents: ["build the demo page"],
      candidateActionNames: [options.candidate],
      replyText: options.draft,
      extra: { replyEffectStatus: "pending" },
    }),
    ...options.plannerCalls,
  ]);
  runtime.actions = options.actions as never;
  const result = await runStage1({
    runtime,
    message: makeMessage({
      text: "build me a demo page",
      channelType: ChannelType.DM,
    }),
  });
  return { runtime, result };
}

const DRAFT = "on it. building the page now, will ping you when it's live.";

describe("accepted async handoff through the message pipeline", () => {
  it("delivers the held Stage-1 ack with one planner call", async () => {
    const { runtime, result } = await runHandoffTurn({
      draft: DRAFT,
      candidate: "BUILD_SPAWN",
      plannerCalls: [
        plannerCall("BUILD_SPAWN", {
          task: "Build a demo page.",
          eliza_turn_scope: "final",
        }),
      ],
      actions: [{ ...spawnAction, handler: spawnHandler() }],
    });
    expect(result).toMatchObject({
      kind: "planned_reply",
      result: { responseContent: { text: DRAFT } },
    });
    // Stage 1 and one planner call; no synthesis, rescue, recovery or review.
    expect(useModelCalls(runtime).map(([type]) => type)).toEqual([
      ModelType.RESPONSE_HANDLER,
      ModelType.ACTION_PLANNER,
    ]);
  });

  it("delivers the held ack once when a nested sub-planner ran the handoff", async () => {
    const { runtime, result } = await runHandoffTurn({
      draft: DRAFT,
      candidate: "BUILD",
      plannerCalls: [
        // The umbrella without its discriminator runs the sub-planner.
        plannerCall("BUILD", {
          task: "Build a demo page.",
          eliza_turn_scope: "final",
        }),
        plannerCall("BUILD_SPAWN", {
          task: "Build a demo page.",
          eliza_turn_scope: "final",
        }),
      ],
      actions: [
        {
          name: "BUILD",
          description: "Coding builds.",
          contexts: ["general"],
          asyncHandoff: true,
          suppressEarlyReply: true,
          subActions: ["BUILD_SPAWN"],
          parameters: [{ name: "task", schema: { type: "string" } }],
          validate: async () => true,
          handler: vi.fn(async () => ({ success: false })),
        },
        { ...spawnAction, handler: spawnHandler() },
      ],
    });
    expect(result).toMatchObject({
      kind: "planned_reply",
      result: { responseContent: { text: DRAFT } },
    });
    expect(useModelCalls(runtime).map(([type]) => type)).toEqual([
      ModelType.RESPONSE_HANDLER,
      ModelType.ACTION_PLANNER,
      ModelType.ACTION_PLANNER,
    ]);
  });
});
