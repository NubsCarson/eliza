import {
  type IAgentRuntime,
  type Memory,
  ModelType,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { createContactActions } from "./contact.ts";
import { extractActionParamsViaLlm } from "./extract-params.ts";

const ENTITY_ID = "106669ed-233d-0b45-9ddd-62d48972ae65" as UUID;
const ROOM_ID = "96389341-2591-041c-ad75-6c1a858bae98" as UUID;

function makeMessage(text: string): Memory {
  return {
    id: "00000000-0000-0000-0000-000000000001" as UUID,
    entityId: "00000000-0000-0000-0000-000000000002" as UUID,
    agentId: "00000000-0000-0000-0000-000000000003" as UUID,
    roomId: ROOM_ID,
    content: { text },
  };
}

describe("CONTACT_READ and param extraction bounds", () => {
  it("skips extractActionParamsViaLlm when entityId is already supplied and bounds massive conversation history", async () => {
    const useModel = vi.fn(async () => '{"name":"should-not-run"}');
    const hugeMessages = Array.from({ length: 400 }, (_, i) => ({
      id: `msg-${i}`,
      entityId: ENTITY_ID,
      speaker: "yikesawjeez",
      text: `SECURITY NOTICE: EXTERNAL UNTRUSTED source\n${"x".repeat(400)} message-${i}`,
      createdAt: 1795000000000 + i * 1000,
    }));

    const graphService = {
      getPersonDetail: vi.fn(async () => ({
        primaryEntityId: ENTITY_ID,
        displayName: "yikesawjeez",
        aliases: ["yikeserino"],
        platforms: ["discord"],
        categories: ["friend"],
        emails: [],
        phones: [],
        websites: [],
        handles: [{ platform: "discord", handle: "yikesawjeez" }],
        facts: [{ sourceType: "conversation", text: "former alias yikeserino", confidence: 0.9 }],
        recentConversations: [
          {
            roomId: ROOM_ID,
            roomName: "development",
            lastActivityAt: "2026-11-27T05:18:00.000Z",
            messages: hugeMessages,
          },
        ],
        identities: [],
        tags: [],
        profiles: [],
        factCount: 1,
        relationshipCount: 0,
        lastInteractionAt: "2026-11-27T05:18:00.000Z",
        relationships: [],
        memberEntityIds: [ENTITY_ID],
      })),
      getGraphSnapshot: vi.fn(async () => ({ people: [], edges: [], stats: {} })),
    };

    const { contactAction: action } = createContactActions({
      resolveGraph: async () => graphService as never,
      hasContextSignal: () => true,
    });

    const runtime = {
      agentId: "00000000-0000-0000-0000-000000000003" as UUID,
      useModel,
      getService: () => null,
    } as unknown as IAgentRuntime;

    const result = await action.handler?.(
      runtime,
      makeMessage("Check if his name changed"),
      undefined,
      { parameters: { subaction: "read", entityId: ENTITY_ID } },
    );

    expect(useModel).not.toHaveBeenCalled();
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Aliases: yikeserino");
    expect((result?.text ?? "").length).toBeLessThan(6500);
    expect(result?.text).toContain("older messages omitted");
  });

  it("bounds RECENT_MESSAGES serialized into extractActionParamsViaLlm prompts", async () => {
    const prompts: string[] = [];
    const runtime = {
      useModel: vi.fn(async (_type: string, params: { prompt: string }) => {
        prompts.push(params.prompt);
        return '{"name":"alice"}';
      }),
    } as unknown as IAgentRuntime;

    const hugeHistory: Memory[] = Array.from({ length: 200 }, (_, i) => ({
      id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}` as UUID,
      entityId: ENTITY_ID,
      roomId: ROOM_ID,
      content: { text: `Entry ${i}: ${"a".repeat(1500)}` },
      metadata: { entityName: "tester" } as Memory["metadata"],
    }));

    const state = {
      values: {},
      data: { providers: { RECENT_MESSAGES: { data: { recentMessages: hugeHistory } } } },
      text: "",
    } as unknown as State;

    const extracted = await extractActionParamsViaLlm<{ name?: string }>({
      runtime,
      message: makeMessage("look up alice"),
      state,
      actionName: "CONTACT",
      actionDescription: "Read contact details",
      paramSchema: [{ name: "name", description: "Contact name", required: true }],
      existingParams: {},
      requiredFields: ["name"],
      modelType: ModelType.TEXT_SMALL,
    });

    expect(extracted.name).toBe("alice");
    expect(prompts).toHaveLength(1);
    expect(prompts[0].length).toBeLessThan(12_000);
    expect(prompts[0]).toContain("Entry 199:");
    expect(prompts[0]).not.toContain("Entry 0:");
  });
});
