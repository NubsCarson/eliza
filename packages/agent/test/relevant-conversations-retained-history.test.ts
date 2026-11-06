/** Real host provider, canonical audience checks and durable SQLite originals; no model or storage substitutions. */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentRuntime,
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  collectCompletionContextSources,
  hashStableJson,
  type Memory,
  stringToUuid,
  type UUID,
} from "@elizaos/core";
import {
  HISTORY_RETENTION_EVALUATOR,
  HISTORY_TURN_CHAR_BUDGET,
  historyRetentionContext,
  visibleHistoryEventIds,
} from "@elizaos/plugin-assistant";
import { SQLiteDatabaseAdapter } from "@elizaos/testing/runtime";
import { expect, it } from "vitest";
import {
  applyHistoryRetentionReview,
  prepareHistoryRetention,
} from "../../../plugins/plugin-assistant/src/runtime/history-retention.ts";
import { relevantConversationsProvider } from "../src/providers/relevant-conversations.ts";

it("keeps recalled retained originals and an unreviewed one the turn budget hides, and drops a reviewer-deferred one", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "relevant-conversations-retained-"),
  );
  const owner = randomUUID() as UUID;
  const runtime = new AgentRuntime({
    agentId: randomUUID() as UUID,
    character: {
      name: "Retained recall",
      bio: [],
      settings: { ELIZA_ADMIN_ENTITY_ID: owner },
    },
    logLevel: "fatal",
  });
  runtime.registerDatabaseAdapter(
    SQLiteDatabaseAdapter.create(
      join(directory, "agent.sqlite"),
      runtime.agentId,
    ),
  );
  await runtime.initialize({ skipMigrations: true });
  try {
    const worldId = randomUUID() as UUID;
    const roomId = randomUUID() as UUID;
    // Lexical recall reads this room, so it also holds the reviewed dialogue.
    const sourceRoomId = stringToUuid("Retained recall-hash-memory-room");
    await runtime.createWorld({
      id: worldId,
      agentId: runtime.agentId,
      name: "Owner world",
      metadata: {
        roles: { [owner]: "OWNER" },
        roleSources: { [owner]: "owner" },
        ownership: { ownerId: owner },
      },
    });
    await runtime.createEntities([
      { id: owner, agentId: runtime.agentId, names: ["Owner"] },
      {
        id: runtime.agentId,
        agentId: runtime.agentId,
        names: ["Retained recall"],
      },
    ]);
    for (const id of [roomId, sourceRoomId]) {
      await runtime.createRooms([
        {
          id,
          agentId: runtime.agentId,
          worldId,
          type: ChannelType.DM,
          source: "test",
        },
      ]);
      await runtime.addParticipant(owner, id);
      await runtime.addParticipant(runtime.agentId, id);
    }
    const rule = "Orchid report rule: never email Bob without asking me first.";
    const deferred = "Orchid report note: Bob liked the draft.";
    const unreviewed = "Orchid report reminder: Bob reads the PDF.";
    // The rule and the spec together exceed one turn's budget. The newer
    // garden log alone fills the unreviewed run's budget.
    const owned = [
      rule.padEnd(HISTORY_TURN_CHAR_BUDGET / 2, "."),
      "Project spec: ".padEnd(HISTORY_TURN_CHAR_BUDGET * 0.75, "."),
      // Longer than the deferral note, so the discovery view is the shorter one.
      deferred.padEnd(HISTORY_TURN_CHAR_BUDGET / 40, "."),
      unreviewed.padEnd(HISTORY_TURN_CHAR_BUDGET / 40, "."),
      "Garden log: ".padEnd(HISTORY_TURN_CHAR_BUDGET, "."),
      ...Array.from({ length: 5 }, (_, i) => `Weather log ${i}: sunny.`),
    ];
    const created: Memory[] = [];
    const start = Date.now() - 60_000;
    for (const [i, text] of owned.entries()) {
      for (const [entityId, body, source] of [
        [owner, text, i === 1 ? "test" : "hash_memory"],
        [runtime.agentId, `Noted ${i}.`, "test"],
      ] as const) {
        const memory: Memory = {
          id: randomUUID() as UUID,
          roomId: sourceRoomId,
          entityId,
          agentId: runtime.agentId,
          content: { text: body, source },
          createdAt: start + created.length * 1_000,
        };
        await runtime.createMemory(memory, "messages");
        created.push(memory);
      }
    }
    const [ruleMemory, , specMemory, , deferredMemory, , unreviewedMemory] =
      created;
    runtime.registerProvider(relevantConversationsProvider);
    const message: Memory = {
      id: randomUUID() as UUID,
      entityId: owner,
      agentId: runtime.agentId,
      roomId,
      content: {
        text: "Should I email the orchid report to Bob?",
        source: "test",
        channelType: ChannelType.DM,
      },
    };
    await attestDeliveryAudienceFromCanonicalRoom(runtime, message);

    // The background review reached the deferred note: it retains the rule and
    // the newer spec and defers the rest. Later originals are unreviewed.
    const context = historyRetentionContext(
      runtime,
      { ...message, roomId: sourceRoomId },
      await runtime.getMemories({
        agentId: runtime.agentId,
        roomId: sourceRoomId,
        tableName: "messages",
        unique: false,
        includeEmbedding: false,
        orderDirection: "asc",
      }),
    );
    const scope = { agentId: runtime.agentId, roomId: sourceRoomId };
    const prepared = prepareHistoryRetention(
      context,
      scope,
      null,
      "evidence",
      collectCompletionContextSources(context).findIndex(
        (source) => source.event.id === `history:${unreviewedMemory.id}`,
      ),
    );
    const keep = new Set(
      [ruleMemory, specMemory].map((memory) => `history:${memory.id}`),
    );
    const checkpoint = applyHistoryRetentionReview(prepared, {
      sourceSetId: prepared.sourceSetId,
      complete: true,
      retainSourceIds: prepared.candidates
        .filter((source) => keep.has(source.event.id))
        .map((source) => source.id),
      deferSourceIds: prepared.candidates
        .filter((source) => !keep.has(source.event.id))
        .map((source) => source.id),
      uncertainSourceIds: [],
      dependencyGroups: [],
    });
    // Retained originals are always shown; the unreviewed reminder is not.
    const visible = visibleHistoryEventIds(context, scope, checkpoint);
    expect(visible?.has(`history:${specMemory.id}`)).toBe(true);
    expect(visible?.has(`history:${ruleMemory.id}`)).toBe(true);
    expect(visible?.has(`history:${deferredMemory.id}`)).toBe(false);
    expect(visible?.has(`history:${unreviewedMemory.id}`)).toBe(false);
    const progressScope = {
      agentId: runtime.agentId,
      roomId: sourceRoomId,
      entityId: owner,
      evaluatorName: HISTORY_RETENTION_EVALUATOR,
      version: 1,
    };
    await runtime.setCache(
      `evaluator-progress:${hashStableJson(progressScope)}`,
      {
        scope: progressScope,
        completed: {},
        progressState: checkpoint,
      },
    );

    const recalled = await relevantConversationsProvider.get(runtime, message, {
      text: "",
      values: {},
      data: {},
    });
    expect(recalled.text).toContain(rule);
    expect(recalled.text).toContain(deferred);
    expect(recalled.text).toContain(unreviewed);
    expect(recalled.discoveryText).toContain(rule);
    expect(recalled.discoveryText).toContain(unreviewed);
    expect(recalled.discoveryText).not.toContain(deferred);
    expect(recalled.discoveryText).toContain(
      "Other reviewed conversation originals are deferred, not absent.",
    );
  } finally {
    await runtime.stop();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
