/**
 * Renaming an agent with a pinned id must keep its web conversations readable
 * and an owner-addressed delivery must reach chat when no conversation is
 * registered.
 */

import {
  type AgentRuntime,
  ChannelType,
  createReminderPresentation,
  MESSAGE_SOURCE_CLIENT_CHAT,
  MESSAGE_SOURCE_CODING_AGENT,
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
import { routeAutonomyTextToUser } from "../src/api/server-helpers-swarm.ts";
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

function reminder(ownerId: string, text: string) {
  const at = "2030-01-01T00:00:00.000Z";
  return {
    presentation: createReminderPresentation(text, text, "Reminder"),
    reference: {
      ownerType: "occurrence" as const,
      ownerId,
      subjectType: "owner" as const,
      scheduledFor: at,
      dueAt: at,
    },
  };
}

it("restores and delivers into conversations a renamed agent created under its earlier names", async () => {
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
    const currentRoom = await seedNameKeyedConversation(
      runtime,
      CURRENT_NAME,
      "conv-current-name",
    );
    const state = createState();

    // A reminder fires while the boot restore is still running and nothing is
    // registered yet: it waits for the restore and lands in a restored chat
    // instead of an inbox-only notification or a duplicate new chat.
    state.conversationRestorePromise = restoreConversationsFromDb(
      runtime,
      state,
    ).then(() => undefined);
    const ownerId = stringToUuid("basil-occurrence");
    const { presentation, reference } = reminder(ownerId, "water the basil");
    const published: unknown[] = [];
    await routeAutonomyTextToUser(
      state,
      "water the basil",
      "reminder",
      presentation,
      reference,
      async (target) => {
        published.push(target);
      },
    );

    expect([...state.conversations.keys()].sort()).toEqual([
      "conv-current-name",
      "conv-former-name",
    ]);
    const delivered = (
      await runtime.getMemoriesByRoomIds({
        roomIds: [formerRoom, currentRoom],
        tableName: "messages",
      })
    ).filter((memory) => memory.content.source === "reminder");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.content.metadata).toMatchObject({ ownerId });
    const target = [...state.conversations.values()].find(
      (conversation) => conversation.roomId === delivered[0]?.roomId,
    );
    expect(published).toEqual([
      { conversationId: target?.id, messageId: delivered[0]?.id },
    ]);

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

it("creates the owner's conversation for a durable delivery when none exists and keeps it across a rename", async () => {
  const { runtime, createState, cleanup } = await createWebChatFixture(
    CURRENT_NAME,
    [CURRENT_NAME],
  );
  try {
    const state = createState();
    const suppressedPublishes: unknown[] = [];

    // Relays and feed-only sources never open a conversation.
    await routeAutonomyTextToUser(
      state,
      "sub-agent progress",
      MESSAGE_SOURCE_CODING_AGENT,
    );
    await routeAutonomyTextToUser(
      state,
      "workflow ran",
      "workflow",
      undefined,
      undefined,
      async (target) => {
        suppressedPublishes.push(target);
      },
    );
    expect(state.conversations.size).toBe(0);
    expect(suppressedPublishes).toEqual([undefined]);

    const { presentation, reference } = reminder(
      stringToUuid("stretch-occurrence"),
      "stretch",
    );
    await routeAutonomyTextToUser(
      state,
      "stretch",
      "reminder",
      presentation,
      reference,
    );

    expect(state.conversations.size).toBe(1);
    const [conversation] = state.conversations.values();
    if (!conversation) throw new Error("owner conversation missing");
    expect((await runtime.getRoom(conversation.roomId))?.worldId).toBe(
      webChatWorldId(runtime.agentId),
    );

    // Renaming the agent leaves its id-keyed world, and the chat, in place.
    runtime.character.name = "Renamed Again";
    const relaunched = createState();
    expect(await restoreConversationsFromDb(runtime, relaunched)).toBe(1);
    expect(relaunched.conversations.get(conversation.id)?.roomId).toBe(
      conversation.roomId,
    );
  } finally {
    await cleanup();
  }
}, 120_000);
