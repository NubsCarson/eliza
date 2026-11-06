/** Real-PGlite owner fixture for the recent-conversations provider suites: an attested owner DM as the current room plus one telegram DM holding the given bodies, oldest first. */
import { randomUUID } from "node:crypto";
import {
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  type Memory,
  type State,
  type UUID,
} from "@elizaos/core";
import { memoryAction } from "@elizaos/plugin-assistant";
import { createTestRuntime } from "@elizaos/testing/runtime";

export const emptyState = { values: {}, data: {}, text: "" } as State;

export async function seedOwnerCrossRoomHistory(bodies: readonly string[]) {
  const ownerId = randomUUID() as UUID;
  const worldId = randomUUID() as UUID;
  const currentRoomId = randomUUID() as UUID;
  const otherRoomId = randomUUID() as UUID;
  const fixture = await createTestRuntime({
    settings: { ELIZA_ADMIN_ENTITY_ID: ownerId },
  });
  const { runtime } = fixture;
  try {
    await runtime.createEntity({
      id: ownerId,
      agentId: runtime.agentId,
      names: ["Owner"],
    });
    await runtime.ensureWorldExists({
      id: worldId,
      agentId: runtime.agentId,
      name: "Owner world",
    });
    for (const [id, source] of [
      [currentRoomId, "client_chat"],
      [otherRoomId, "telegram"],
    ] as const) {
      await runtime.ensureRoomExists({
        id,
        agentId: runtime.agentId,
        worldId,
        name: `${source} dm`,
        source,
        type: ChannelType.DM,
      });
      await runtime.ensureParticipantInRoom(ownerId, id);
      await runtime.ensureParticipantInRoom(runtime.agentId, id);
    }
    let createdAt = Date.now() - 60_000;
    for (const text of bodies) {
      createdAt += 1_000;
      await runtime.createMemory(
        {
          id: randomUUID() as UUID,
          entityId: ownerId,
          agentId: runtime.agentId,
          roomId: otherRoomId,
          content: { text, source: "telegram" },
          createdAt,
        },
        "messages",
      );
    }
  } catch (error) {
    await fixture.cleanup();
    throw error;
  }

  return {
    ...fixture,
    otherRoomId,
    /** A new owner turn in the current room with its audience attested. */
    async currentTurn(): Promise<Memory> {
      const message: Memory = {
        id: randomUUID() as UUID,
        entityId: ownerId,
        agentId: runtime.agentId,
        roomId: currentRoomId,
        content: { text: "what did I say before?", source: "client_chat" },
        createdAt: Date.now(),
      };
      await attestDeliveryAudienceFromCanonicalRoom(runtime, message);
      return message;
    },
    async withMemoryAction<T>(run: () => Promise<T>) {
      runtime.registerAction(memoryAction);
      try {
        return await run();
      } finally {
        runtime.unregisterAction(memoryAction.name);
      }
    },
  };
}
