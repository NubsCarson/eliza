/** Seeds a world owned by `owner` with an ADMIN member, a shared GROUP room and the owner's DM. */
import { randomUUID } from "node:crypto";
import {
  ChannelType,
  type IAgentRuntime,
  type Memory,
  type UUID,
} from "@elizaos/core";

export async function seedOwnerWorld(
  runtime: IAgentRuntime,
  owner: UUID,
  admin: UUID,
) {
  const worldId = randomUUID() as UUID;
  const groupRoomId = randomUUID() as UUID;
  const dmRoomId = randomUUID() as UUID;
  await runtime.createWorld({
    id: worldId,
    agentId: runtime.agentId,
    name: "Owner world",
    metadata: {
      roles: { [owner]: "OWNER", [admin]: "ADMIN" },
      ownership: { ownerId: owner },
    },
  });
  await runtime.createEntities([
    { id: owner, agentId: runtime.agentId, names: ["Owner"] },
    { id: admin, agentId: runtime.agentId, names: ["Admin"] },
  ]);
  await runtime.createRooms([
    {
      id: groupRoomId,
      agentId: runtime.agentId,
      worldId,
      type: ChannelType.GROUP,
      source: "test",
    },
    {
      id: dmRoomId,
      agentId: runtime.agentId,
      worldId,
      type: ChannelType.DM,
      source: "test",
    },
  ]);
  for (const entityId of [owner, admin, runtime.agentId]) {
    await runtime.addParticipant(entityId, groupRoomId);
  }
  for (const entityId of [owner, runtime.agentId]) {
    await runtime.addParticipant(entityId, dmRoomId);
  }
  return {
    worldId,
    groupRoomId,
    dmRoomId,
    messageFrom: (entityId: UUID, roomId: UUID): Memory => ({
      id: randomUUID() as UUID,
      entityId,
      agentId: runtime.agentId,
      roomId,
      content: { text: "what reminders do i have tomorrow" },
    }),
  };
}
