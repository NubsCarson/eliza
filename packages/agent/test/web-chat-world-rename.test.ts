/**
 * Renaming an agent with a pinned id must not cut it off from its web
 * conversations, and an owner-addressed delivery must reach chat even when no
 * conversation is registered.
 *
 * Live 2026-10-07: renaming the agent from "Eliza" to "remilio nubilio" moved
 * the name-keyed web-chat world, so the boot restore found none of the agent's
 * 39 conversations and an in-app reminder took the notification-only branch of
 * routeAutonomyTextToUser instead of landing in chat.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentRuntime,
  ChannelType,
  createCharacter,
  createReminderPresentation,
  MESSAGE_SOURCE_CLIENT_CHAT,
  MESSAGE_SOURCE_CODING_AGENT,
  stringToUuid,
  type UUID,
} from "@elizaos/core";
import {
  DatabaseMigrationService,
  type DrizzleDatabase,
  PGliteClientManager,
  PgliteDatabaseAdapter,
  plugin as sqlPlugin,
} from "@elizaos/plugin-sql";
import { expect, it } from "vitest";
import {
  legacyWebChatWorldId,
  restoreConversationFromDb,
  restoreConversationsFromDb,
  webChatWorldId,
} from "../src/api/conversation-restore.ts";
import { ensureConversationRoom } from "../src/api/conversation-routes.ts";
import { routeAutonomyTextToUser } from "../src/api/server-helpers-swarm.ts";
import type { ServerState } from "../src/api/server-types.ts";

const AGENT_ID = "00000000-0000-0000-0000-00000000b850" as UUID;
const OWNER_ID = stringToUuid("web-chat-world-rename-owner");
const FORMER_NAME = "Eliza";
const CURRENT_NAME = "remilio nubilio";

async function createFixture(agentEntityNames: string[]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-chat-world-"));
  const cm = new PGliteClientManager({ dataDir });
  await cm.initialize();
  const adapter = new PgliteDatabaseAdapter(AGENT_ID, cm);
  await adapter.init();
  const character = createCharacter({ name: CURRENT_NAME, bio: [] });
  const runtime = new AgentRuntime({
    character: { ...character, id: undefined },
    agentId: AGENT_ID,
    plugins: [sqlPlugin],
  });
  runtime.registerDatabaseAdapter(adapter);
  const migrations = new DatabaseMigrationService();
  await migrations.initializeWithDatabase(
    adapter.getDatabase() as DrizzleDatabase,
  );
  migrations.discoverAndRegisterPluginSchemas([sqlPlugin]);
  await migrations.runAllPluginMigrations();
  await adapter.createAgent({
    ...character,
    id: AGENT_ID,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  await runtime.createEntity({
    id: AGENT_ID,
    agentId: AGENT_ID,
    names: agentEntityNames,
  } as never);
  await runtime.createEntity({
    id: OWNER_ID,
    agentId: AGENT_ID,
    names: ["Owner"],
  } as never);
  const createState = () =>
    ({
      runtime,
      config: { user: { name: "Owner" } },
      agentName: runtime.character.name,
      adminEntityId: OWNER_ID,
      chatUserId: OWNER_ID,
      logBuffer: [],
      conversations: new Map(),
      activeConversationId: null,
      activeChatTurnCount: 0,
      conversationRestorePromise: null,
      deletedConversationIds: new Set<string>(),
      broadcastWs: null,
    }) as unknown as ServerState;
  const cleanup = async () => {
    await adapter.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { runtime, createState, cleanup };
}

/** A conversation room exactly as the name-keyed code created it. */
async function seedNameKeyedConversation(
  runtime: AgentRuntime,
  agentName: string,
  convId: string,
  text: string,
): Promise<UUID> {
  const roomId = stringToUuid(`web-conv-${convId}`);
  await runtime.ensureConnection({
    entityId: OWNER_ID,
    roomId,
    roomName: `Chat under ${agentName}`,
    worldId: legacyWebChatWorldId(agentName),
    userName: "Owner",
    source: MESSAGE_SOURCE_CLIENT_CHAT,
    channelId: `web-conv-${convId}`,
    type: ChannelType.DM,
    messageServerId: stringToUuid(`${agentName}-web-server`),
    metadata: { ownership: { ownerId: OWNER_ID } },
  });
  await runtime.createMemory(
    {
      entityId: OWNER_ID,
      agentId: AGENT_ID,
      roomId,
      content: { text },
    } as never,
    "messages",
  );
  return roomId;
}

function reminder(ownerId: string, text: string) {
  const at = "2026-10-07T03:14:54.155Z";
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
  const { runtime, createState, cleanup } = await createFixture([
    CURRENT_NAME,
    FORMER_NAME,
  ]);
  try {
    const formerRoom = await seedNameKeyedConversation(
      runtime,
      FORMER_NAME,
      "conv-former-name",
      "chat from before the rename",
    );
    const currentRoom = await seedNameKeyedConversation(
      runtime,
      CURRENT_NAME,
      "conv-current-name",
      "chat from before the id-keyed world",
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
      entityId: OWNER_ID,
      role: "OWNER",
      userName: "Owner",
      grantSource: "owner",
    });
    expect((await runtime.getRoom(formerRoom))?.worldId).toBe(
      webChatWorldId(AGENT_ID),
    );
    const relaunched = createState();
    expect(await restoreConversationsFromDb(runtime, relaunched)).toBe(2);
  } finally {
    await cleanup();
  }
}, 120_000);

it("creates the owner's conversation for a durable delivery when none exists and keeps it across a rename", async () => {
  const { runtime, createState, cleanup } = await createFixture([CURRENT_NAME]);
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

    const ownerId = stringToUuid("stretch-occurrence");
    const { presentation, reference } = reminder(ownerId, "stretch");
    const published: unknown[] = [];
    await routeAutonomyTextToUser(
      state,
      "stretch",
      "reminder",
      presentation,
      reference,
      async (target) => {
        published.push(target);
      },
    );

    expect(state.conversations.size).toBe(1);
    const [conversation] = state.conversations.values();
    if (!conversation) throw new Error("owner conversation missing");
    expect((await runtime.getRoom(conversation.roomId))?.worldId).toBe(
      webChatWorldId(AGENT_ID),
    );
    const messages = await runtime.getMemories({
      roomId: conversation.roomId,
      tableName: "messages",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toMatchObject({
      text: "stretch",
      source: "reminder",
      metadata: { ownerId },
    });
    expect(published).toEqual([
      { conversationId: conversation.id, messageId: messages[0]?.id },
    ]);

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
