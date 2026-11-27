import {
  CONTEXT_ROUTING_STATE_KEY,
  type IAgentRuntime,
  type Memory,
  ModelType,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { createPlannerToolDiscoveryAction } from "../../../services/message/tool-discovery.ts";
import { generateMediaAction } from "./generateMedia.ts";

const AGENT_ID = "00000000-0000-0000-0000-000000000011" as UUID;
const ROOM_ID = "00000000-0000-0000-0000-000000000022" as UUID;

describe("GENERATE_MEDIA validation and DISCOVER_ACTIONS media discovery", () => {
  it("validates during media context discovery even for short bump or empty text when IMAGE model is registered", async () => {
    const runtime = {
      agentId: AGENT_ID,
      getService: () => null,
      getModel: (modelType: string) =>
        modelType === ModelType.IMAGE ? async () => [{ url: "https://example.com/a.png" }] : undefined,
    } as unknown as IAgentRuntime;

    const state = {
      values: {
        [CONTEXT_ROUTING_STATE_KEY]: {
          primaryContext: "media",
          secondaryContexts: [],
        },
      },
      data: {},
      text: "",
    } as unknown as State;

    const bumpMessage: Memory = {
      id: "00000000-0000-0000-0000-000000000033" as UUID,
      entityId: "00000000-0000-0000-0000-000000000044" as UUID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      content: { text: "@remilio nubilio ^" },
    };
    const emptyMessage: Memory = {
      ...bumpMessage,
      content: { text: "   " },
    };

    expect(
      await generateMediaAction.validate(runtime, bumpMessage, state),
    ).toBe(true);
    expect(
      await generateMediaAction.validate(runtime, emptyMessage, state),
    ).toBe(true);
  });

  it("exposes GENERATE_MEDIA on DISCOVER_ACTIONS(mode=load, contexts=[media]) for a short bump message", async () => {
    const loaded: string[][] = [];
    const runtime = {
      agentId: AGENT_ID,
      contexts: { get: () => undefined },
    } as unknown as IAgentRuntime;
    const message: Memory = {
      id: "00000000-0000-0000-0000-000000000033" as UUID,
      entityId: "00000000-0000-0000-0000-000000000044" as UUID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      content: { text: "@remilio nubilio ^" },
    };

    const discovery = createPlannerToolDiscoveryAction(
      [generateMediaAction],
      (actions) => loaded.push(actions.map((a) => a.name)),
      async () => [generateMediaAction],
      { deferNameIndex: true },
    );

    const result = await discovery.handler?.(runtime, message, undefined, {
      parameters: { mode: "load", contexts: ["media"] },
    });

    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toContain("GENERATE_MEDIA");
    expect(loaded[0]).toContain("GENERATE_MEDIA");
  });
});
