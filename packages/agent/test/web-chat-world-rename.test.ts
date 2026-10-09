/**
 * Renaming an agent with a pinned id must keep its web conversations readable.
 */

import {
  type AgentRuntime,
  ChannelType,
  MESSAGE_SOURCE_CLIENT_CHAT,
  stringToUuid,
  type UUID,
} from "@elizaos/core";
import { expect, it } from "vitest";
import {
  restoreConversationFromDb,
  restoreConversationsFromDb,
  webChatWorldId,
} from "../src/api/conversation-restore.ts";
import { ensureConversationRoom } from "../src/api/conversation-routes.ts";
import {
  createWebChatFixture,
  WEB_CHAT_ADMIN_ID,
} from "./support/web-chat-runtime.ts";

const FORMER_NAME = "Eliza";
const CURRENT_NAME = "Renamed Agent";

/** A conversation room exactly as the name-keyed code created it. */
async function seedNameKeyedConversation(
  runtime: AgentRuntime,
  agentName: string,
  convId: string,
): Promise<UUID> {
  const roomId = stringToUuid(`web-conv-${convId}`);
  await runtime.ensureConnection({
    entityId: WEB_CHAT_ADMIN_ID,
    roomId,
    roomName: `Chat under ${agentName}`,
    worldId: stringToUuid(`${agentName}-web-chat-world`),
    userName: "Owner",
    source: MESSAGE_SOURCE_CLIENT_CHAT,
    channelId: `web-conv-${convId}`,
    type: ChannelType.DM,
    messageServerId: stringToUuid(`${agentName}-web-server`),
    metadata: { ownership: { ownerId: WEB_CHAT_ADMIN_ID } },
  });
  await runtime.createMemory(
    {
      entityId: WEB_CHAT_ADMIN_ID,
      agentId: runtime.agentId,
      roomId,
      content: { text: "chat from before the rename" },
    } as never,
    "messages",
  );
  return roomId;
}

it("restores conversations a renamed agent created under its earlier names", async () => {
  const { runtime, createState, cleanup } = await createWebChatFixture(
    CURRENT_NAME,
    [CURRENT_NAME, FORMER_NAME],
  );
  try {
    const formerRoom = await seedNameKeyedConversation(
      runtime,
      FORMER_NAME,
      "conv-former-name",
    );
    await seedNameKeyedConversation(runtime, CURRENT_NAME, "conv-current-name");
    const state = createState();

    expect(await restoreConversationsFromDb(runtime, state)).toBe(2);

    // An evicted conversation still restores from its legacy world on lookup.
    state.conversations.delete("conv-former-name");
    expect(
      (await restoreConversationFromDb(runtime, state, "conv-former-name"))
        ?.roomId,
    ).toBe(formerRoom);

    // Connecting the conversation moves its room into the id-keyed world, where
    // a later restore still finds it.
    const conversation = state.conversations.get("conv-former-name");
    if (!conversation) throw new Error("former-name conversation missing");
    await ensureConversationRoom(state, runtime, conversation, {
      entityId: WEB_CHAT_ADMIN_ID,
      role: "OWNER",
      userName: "Owner",
      grantSource: "owner",
    });
    expect((await runtime.getRoom(formerRoom))?.worldId).toBe(
      webChatWorldId(runtime.agentId),
    );
    const relaunched = createState();
    expect(await restoreConversationsFromDb(runtime, relaunched)).toBe(2);
  } finally {
    await cleanup();
  }
}, 120_000);
