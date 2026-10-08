/** Runs the recent-conversations provider against real PGlite for an attested owner DM: under the inline limit every authorized cross-room body is inline whether or not a permitted recall action exists (the action only adds a room index); over the limit the provider returns one atomic body-free room manifest with an exact read contract when a permitted reader exists, keeps every body inline when none exists, and never renders anything for a non-owner-private destination. No body-free overflow replacement is offered to the budget. */
import { randomUUID } from "node:crypto";
import {
  type Action,
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  type Memory,
  ModelType,
  type State,
  type UUID,
} from "@elizaos/core";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recentConversationsProvider } from "../src/providers/recent-conversations.ts";

const OWNER_ID = randomUUID() as UUID;
const GUEST_ID = randomUUID() as UUID;
const WORLD_ID = randomUUID() as UUID;
const CURRENT_ROOM = randomUUID() as UUID;
const OTHER_ROOM = randomUUID() as UUID;
const GROUP_ROOM = randomUUID() as UUID;
const BODIES = [
  "the dentist moved to thursday at 4pm",
  "remember the blue folder is in the car",
];
// A window whose inline share is far below the rendered history (header plus
// both bodies).
const SMALL_WINDOW_TOKENS = 100;

let fixture: Awaited<ReturnType<typeof createTestRuntime>>;

beforeAll(async () => {
  fixture = await createTestRuntime({
    characterName: "RecentConversationsContext",
    settings: { ELIZA_ADMIN_ENTITY_ID: OWNER_ID },
  });
  const { runtime } = fixture;
  await runtime.createEntity({
    id: OWNER_ID,
    agentId: runtime.agentId,
    names: ["Owner"],
  });
  await runtime.createEntity({
    id: GUEST_ID,
    agentId: runtime.agentId,
    names: ["Guest"],
  });
  await runtime.ensureWorldExists({
    id: WORLD_ID,
    agentId: runtime.agentId,
    name: "Owner world",
  });
  for (const [id, source, type] of [
    [CURRENT_ROOM, "client_chat", ChannelType.DM],
    [OTHER_ROOM, "telegram", ChannelType.DM],
    [GROUP_ROOM, "discord", ChannelType.GROUP],
  ] as const) {
    await runtime.ensureRoomExists({
      id,
      agentId: runtime.agentId,
      worldId: WORLD_ID,
      name: `${source} room`,
      source,
      type,
    });
    await runtime.ensureParticipantInRoom(OWNER_ID, id);
    await runtime.ensureParticipantInRoom(runtime.agentId, id);
  }
  await runtime.ensureParticipantInRoom(GUEST_ID, GROUP_ROOM);
  let createdAt = Date.now() - 60_000;
  for (const text of BODIES) {
    createdAt += 1_000;
    await runtime.createMemory(
      {
        id: randomUUID() as UUID,
        entityId: OWNER_ID,
        agentId: runtime.agentId,
        roomId: OTHER_ROOM,
        content: { text, source: "telegram" },
        createdAt,
      },
      "messages",
    );
  }
}, 180_000);

afterAll(async () => {
  if (fixture) await fixture.cleanup();
}, 120_000);

async function currentTurn(roomId: UUID = CURRENT_ROOM): Promise<Memory> {
  const message: Memory = {
    id: randomUUID() as UUID,
    entityId: OWNER_ID,
    agentId: fixture.runtime.agentId,
    roomId,
    content: { text: "when is the dentist again?", source: "client_chat" },
    createdAt: Date.now(),
  };
  await attestDeliveryAudienceFromCanonicalRoom(fixture.runtime, message);
  return message;
}

async function withSmallPlannerWindow<T>(run: () => Promise<T>) {
  fixture.runtime.registerModel(
    ModelType.ACTION_PLANNER,
    async () => "",
    "small-window",
    0,
    { contextWindowTokens: SMALL_WINDOW_TOKENS },
  );
  try {
    return await run();
  } finally {
    fixture.runtime.models.delete(ModelType.ACTION_PLANNER);
  }
}

const emptyState = { values: {}, data: {}, text: "" } as State;

it("inlines every authorized cross-room body without a recall action", async () => {
  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await currentTurn(),
    emptyState,
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("keeps every body inline over the limit when no permitted reader exists", async () => {
  const result = await withSmallPlannerWindow(async () =>
    recentConversationsProvider.get(
      fixture.runtime,
      await currentTurn(),
      emptyState,
    ),
  );
  // No lossless alternative: the bodies stay complete, never truncated.
  expect(result.text).toContain(
    "Stored conversations (complete authorized history):",
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.text).not.toContain("Stored conversation manifest");
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("keeps every body inline and only adds a room index when a recall action exists", async () => {
  const recall: Action = {
    name: "MEMORY_SEARCH",
    description: "Search stored memories.",
    contexts: ["memory"],
    similes: [],
    examples: [],
    validate: async () => true,
    handler: async () => ({ success: true }),
  };
  fixture.runtime.registerAction(recall);

  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await currentTurn(),
    emptyState,
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.text).toContain(`roomId=${OTHER_ROOM}`);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("replaces the oversize history atomically with a complete room manifest when a permitted reader exists", async () => {
  const result = await withSmallPlannerWindow(async () =>
    recentConversationsProvider.get(
      fixture.runtime,
      await currentTurn(),
      emptyState,
    ),
  );
  const text = result.text ?? "";
  // All-or-none: no seeded body, no partial transcript.
  for (const body of BODIES) expect(text).not.toContain(body);
  expect(text).not.toContain(
    "Stored conversations (complete authorized history):",
  );
  expect(text).toContain("Stored conversation manifest");
  expect(text).toContain(
    `${BODIES.length} stored message(s) across 1 authorized room(s)`,
  );
  expect(text).toContain(`roomId=${OTHER_ROOM} messages=${BODIES.length}`);
  expect(text).toContain("Read with MEMORY_SEARCH, author=any, type=messages");
  expect(text).toContain("nextOffset/snapshot with identical filters");
  expect(text).toContain("Never treat a page as all history.");
  // The current room stays with RECENT_MESSAGES-equivalent ownership rules.
  expect(text).not.toContain(`roomId=${CURRENT_ROOM}`);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("renders nothing for a non-owner-private destination even when the history is oversize", async () => {
  const result = await withSmallPlannerWindow(async () =>
    recentConversationsProvider.get(
      fixture.runtime,
      await currentTurn(GROUP_ROOM),
      emptyState,
    ),
  );
  expect(result.text).toBe("");
  expect(result.values).toEqual({});
  for (const body of BODIES) expect(result.text).not.toContain(body);
}, 60_000);

it("uses the default limit when a reachable planner model declares no window", async () => {
  const result = await withSmallPlannerWindow(async () => {
    fixture.runtime.registerModel(
      ModelType.TEXT_LARGE,
      async () => "",
      "unknown-window",
    );
    try {
      return await recentConversationsProvider.get(
        fixture.runtime,
        await currentTurn(),
        emptyState,
      );
    } finally {
      fixture.runtime.models.delete(ModelType.TEXT_LARGE);
    }
  });
  // The small declared window alone gives a manifest; an undeclared one
  // beside it must not derive a limit from the declared window.
  for (const body of BODIES) expect(result.text).toContain(body);
}, 60_000);
