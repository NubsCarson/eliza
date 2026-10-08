/** Runs the recent-conversations provider against real PGlite for an attested owner DM: under the inline limit every authorized cross-room body is inline whether or not a permitted recall action exists (the action only adds a room index); over the limit the provider returns one atomic body-free room manifest, whose read contract the MEMORY action executes back to every body, when a permitted reader exists, keeps every body inline when none exists, and never renders anything for a non-owner-private destination. No body-free overflow replacement is offered to the budget. */
import { randomUUID } from "node:crypto";
import {
  attestDeliveryAudienceFromCanonicalRoom,
  ChannelType,
  type Memory,
  ModelType,
  type State,
  type UUID,
} from "@elizaos/core";
import { memoryAction } from "@elizaos/plugin-assistant";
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

async function withMemoryAction<T>(run: () => Promise<T>) {
  fixture.runtime.registerAction(memoryAction);
  try {
    return await run();
  } finally {
    fixture.runtime.unregisterAction(memoryAction.name);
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
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("keeps every body inline and only adds a room index when a recall action exists", async () => {
  const result = await withMemoryAction(async () =>
    recentConversationsProvider.get(
      fixture.runtime,
      await currentTurn(),
      emptyState,
    ),
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.text).toContain(`roomId=${OTHER_ROOM}`);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("replaces the oversize history atomically with a complete room manifest that the recall action reads back", async () => {
  const message = await currentTurn();
  await withMemoryAction(async () => {
    const result = await withSmallPlannerWindow(() =>
      recentConversationsProvider.get(fixture.runtime, message, emptyState),
    );
    const text = result.text ?? "";
    // All-or-none: no seeded body, no partial transcript.
    for (const body of BODIES) expect(text).not.toContain(body);
    expect(text).toContain(`roomId=${OTHER_ROOM} messages=${BODIES.length}`);
    // The current room stays with RECENT_MESSAGES-equivalent ownership rules.
    expect(text).not.toContain(`roomId=${CURRENT_ROOM}`);
    expect(result.overflowText).toBeUndefined();
    expect(result.values?.recentConversationCount).toBe(BODIES.length);

    // The manifest's read contract, executed as written, returns every body.
    const read = await memoryAction.handler(
      fixture.runtime,
      message,
      emptyState,
      {
        parameters: {
          action: "search",
          author: "any",
          type: "messages",
          roomId: OTHER_ROOM,
          query: "",
          limit: 50,
        },
      },
    );
    expect(read).toMatchObject({ success: true });
    for (const body of BODIES) expect(JSON.stringify(read)).toContain(body);
  });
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
}, 60_000);

it("uses the default limit when a reachable planner model declares no window", async () => {
  const result = await withMemoryAction(() =>
    withSmallPlannerWindow(async () => {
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
    }),
  );
  // With a reader, the small declared window alone gives a manifest; an
  // undeclared one beside it must not derive a limit from the declared window.
  for (const body of BODIES) expect(result.text).toContain(body);
}, 60_000);
