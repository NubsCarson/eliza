import {
  type Entity,
  type IAgentRuntime,
  type Memory,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { messageAction } from "./message.ts";

const AGENT_ID = "00000000-0000-0000-0000-000000000011" as UUID;
const ROOM_ID = "00000000-0000-0000-0000-000000000022" as UUID;
const ENTITY_UUID = "106669ed-233d-0b45-9ddd-62d48972ae65" as UUID;
const DISCORD_SNOWFLAKE = "1284887060825509890";

function makeMessage(): Memory {
  return {
    id: "00000000-0000-0000-0000-000000000099" as UUID,
    entityId: "00000000-0000-0000-0000-000000000044" as UUID,
    agentId: AGENT_ID,
    roomId: ROOM_ID,
    content: { text: "check user", source: "discord" },
    metadata: { source: "discord", provider: "discord" } as Memory["metadata"],
  };
}

describe("MESSAGE op=get_user UUID resolution and not-found contract", () => {
  it("resolves an Eliza entity UUID to the entity's Discord snowflake before calling connector.getUser and declares empty effectReceipts", async () => {
    const getUser = vi.fn(async (_rt: unknown, params: { userId?: string }) => {
      if (params.userId === DISCORD_SNOWFLAKE) {
        return {
          id: ENTITY_UUID,
          names: ["yikesawjeez"],
          metadata: { discord: { id: DISCORD_SNOWFLAKE, username: "yikesawjeez" } },
        };
      }
      return null;
    });

    const entity: Entity = {
      id: ENTITY_UUID,
      agentId: AGENT_ID,
      names: ["yikesawjeez", "yikeserino"],
      metadata: {
        discord: { userId: DISCORD_SNOWFLAKE, id: DISCORD_SNOWFLAKE },
      },
    };

    const connector = {
      source: "discord",
      label: "Discord (default)",
      accountId: "default",
      capabilities: ["get_user"],
      supportedTargetKinds: ["user"],
      contexts: ["messaging"],
      getUser,
    };

    const runtime = {
      agentId: AGENT_ID,
      getEntityById: vi.fn(async (id: UUID) => (id === ENTITY_UUID ? entity : null)),
      getRelationships: vi.fn(async () => []),
      getMessageConnectors: () => [connector],
      getService: () => null,
      getServicesByType: () => [],
      getSetting: () => undefined,
    } as unknown as IAgentRuntime;

    const result = await messageAction.handler?.(
      runtime,
      makeMessage(),
      undefined,
      {
        parameters: {
          action: "get_user",
          source: "discord",
          userId: ENTITY_UUID,
        },
      },
    );

    expect(getUser).toHaveBeenCalledWith(
      runtime,
      expect.objectContaining({ userId: DISCORD_SNOWFLAKE }),
    );
    expect(result?.success).toBe(true);
    expect((result as { effectReceipts?: unknown[] })?.effectReceipts).toEqual([]);
  });

  it("returns success:false (USER_NOT_FOUND) when connector.getUser returns null", async () => {
    const getUser = vi.fn(async () => null);
    const connector = {
      source: "discord",
      label: "Discord (default)",
      accountId: "default",
      capabilities: ["get_user"],
      supportedTargetKinds: ["user"],
      contexts: ["messaging"],
      getUser,
    };
    const runtime = {
      agentId: AGENT_ID,
      getEntityById: vi.fn(async () => null),
      getRelationships: vi.fn(async () => []),
      getMessageConnectors: () => [connector],
      getService: () => null,
      getServicesByType: () => [],
      getSetting: () => undefined,
    } as unknown as IAgentRuntime;

    const result = await messageAction.handler?.(
      runtime,
      makeMessage(),
      undefined,
      {
        parameters: {
          action: "get_user",
          source: "discord",
          userId: "999999999999999999",
        },
      },
    );

    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({
      operation: "get_user",
      errorCode: "USER_NOT_FOUND",
      user: null,
    });
  });
});
