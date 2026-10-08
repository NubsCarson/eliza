/** Owns a PGlite-backed runtime with its agent and admin entities, and builds the server state the web chat routes read. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AgentRuntime,
  createCharacter,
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
import type { ServerState } from "../../src/api/server-types.ts";

// Pinned, so the agent id never follows the character name.
const AGENT_ID = "00000000-0000-0000-0000-0000000c4a70" as UUID;
export const WEB_CHAT_ADMIN_ID = stringToUuid("web-chat-admin");

export async function createWebChatFixture(
  characterName: string,
  agentEntityNames: string[],
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-chat-"));
  const cm = new PGliteClientManager({ dataDir });
  await cm.initialize();
  const adapter = new PgliteDatabaseAdapter(AGENT_ID, cm);
  await adapter.init();
  const character = createCharacter({ name: characterName, bio: [] });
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
    id: WEB_CHAT_ADMIN_ID,
    agentId: AGENT_ID,
    names: ["Owner"],
  } as never);
  return {
    runtime,
    /** A fresh server state over the same stored data, as a process start builds one. */
    createState: () =>
      ({
        runtime,
        config: { user: { name: "Owner" } },
        agentName: runtime.character.name,
        adminEntityId: WEB_CHAT_ADMIN_ID,
        chatUserId: WEB_CHAT_ADMIN_ID,
        logBuffer: [],
        conversations: new Map(),
        activeConversationId: null,
        activeChatTurnCount: 0,
        conversationRestorePromise: null,
        deletedConversationIds: new Set<string>(),
        broadcastWs: null,
      }) as unknown as ServerState,
    cleanup: async () => {
      await adapter.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
