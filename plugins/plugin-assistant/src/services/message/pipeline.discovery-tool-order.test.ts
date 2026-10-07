/**
 * Tools loaded by a mid-turn discovery are appended after the tools the
 * planner was already offered. Re-sorting them into the middle changed the
 * cached tool prefix (live 2026-10-07: planner calls after a discovery read
 * 0 of 22,340 and 0 of 12,427 prompt tokens from cache).
 */
import { ChannelType, ModelType, type UUID } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  makeMessage,
  makeRuntime,
  makeState,
  stage1Response,
  useModelCalls,
} from "../../__tests__/stage1/fixtures.js";
import { runV5MessageRuntimeStage1 } from "../message.js";

describe("planner tool order after discovery", () => {
  it("keeps offered tools in place and appends the loaded one", async () => {
    const fetchPage = vi.fn(async () => ({
      success: true,
      text: "Example Domain receipt",
    }));
    const runtime = makeRuntime([
      stage1Response({
        contexts: ["terminal"],
        candidateActionNames: ["HASH_CONTEXT_TEXT"],
        intents: ["fetch the page"],
        replyText: "Fetching it.",
        extra: { replyEffectStatus: "pending" },
      }),
      {
        text: "",
        toolCalls: [
          {
            id: "discover-fetch",
            name: "DISCOVER_ACTIONS",
            arguments: {
              names: ["A_FETCH_PAGE"],
              eliza_turn_scope: "more_work_pending",
            },
          },
        ],
      },
      {
        text: "",
        toolCalls: [
          {
            id: "fetch",
            name: "A_FETCH_PAGE",
            arguments: { eliza_turn_scope: "final" },
          },
        ],
      },
      JSON.stringify({
        decision: "FINISH",
        success: true,
        thought: "Page fetched.",
        messageToUser: "Fetched it.",
      }),
    ]);
    runtime.actions = [
      {
        name: "HASH_CONTEXT_TEXT",
        description: "Hash the requested text.",
        contexts: ["terminal"],
        similes: [],
        examples: [],
        parameters: [],
        validate: async () => true,
        handler: vi.fn(async () => ({ success: true, text: "hash" })),
      },
      {
        name: "A_FETCH_PAGE",
        description: "Fetch the requested page.",
        contexts: ["general"],
        similes: [],
        examples: [],
        parameters: [],
        validate: async () => true,
        handler: fetchPage,
      },
    ] as never;
    await runV5MessageRuntimeStage1({
      runtime,
      message: makeMessage({
        text: "Fetch example.com.",
        channelType: ChannelType.DM,
      }),
      state: makeState(),
      responseId: "00000000-0000-0000-0000-000000000019" as UUID,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
    const planners = useModelCalls(runtime)
      .filter(([type]) => type === ModelType.ACTION_PLANNER)
      .map(([, params]) =>
        (params as { tools: Array<{ name: string }> }).tools
          .map(({ name }) => name)
          .filter((name) => name !== "RESTORE_CONTEXT"),
      );
    expect(planners).toHaveLength(2);
    const [before, after] = planners;
    expect(before).not.toContain("A_FETCH_PAGE");
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.at(-1)).toBe("A_FETCH_PAGE");
  });
});
