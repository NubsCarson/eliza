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
import {
  DEFAULT_RECENT_CONVERSATIONS_MAX_INLINE_CHARS,
  RECENT_CONVERSATIONS_MAX_INLINE_CHARS_SETTING,
  recentConversationsProvider,
  resolveRecentConversationsMaxInlineChars,
} from "../src/providers/recent-conversations.ts";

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
// Far below the rendered inline history (header plus both bodies).
const SMALL_CAP = "64";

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

async function withInlineCap<T>(cap: string, run: () => Promise<T>) {
  fixture.runtime.setSetting(
    RECENT_CONVERSATIONS_MAX_INLINE_CHARS_SETTING,
    cap,
  );
  try {
    return await run();
  } finally {
    fixture.runtime.setSetting(
      RECENT_CONVERSATIONS_MAX_INLINE_CHARS_SETTING,
      null,
    );
  }
}

const emptyState = { values: {}, data: {}, text: "" } as State;

it("inlines every authorized cross-room body without a recall action", async () => {
  expect(resolveRecentConversationsMaxInlineChars(fixture.runtime)).toBe(
    DEFAULT_RECENT_CONVERSATIONS_MAX_INLINE_CHARS,
  );
  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await currentTurn(),
    emptyState,
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
  expect(result.values?.recentConversationsInline).toBe(true);
}, 60_000);

it("keeps every body inline over the limit when no permitted reader exists", async () => {
  const result = await withInlineCap(SMALL_CAP, async () =>
    recentConversationsProvider.get(
      fixture.runtime,
      await currentTurn(),
      emptyState,
    ),
  );
  // No lossless alternative: the bodies stay complete, never truncated.
  expect(result.text?.length).toBeGreaterThan(Number(SMALL_CAP));
  expect(result.text).toContain(
    "Stored conversations (complete authorized history):",
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.text).not.toContain("Stored conversation manifest");
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationsInline).toBe(true);
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
  expect(result.data).toMatchObject({ inline: true, oversize: true });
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
  expect(result.values?.recentConversationsInline).toBe(true);
}, 60_000);

it("replaces the oversize history atomically with a complete room manifest when a permitted reader exists", async () => {
  const result = await withInlineCap(SMALL_CAP, async () =>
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
  expect(text).toContain(`above the ${SMALL_CAP}-character inline limit`);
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
  expect(result.values?.recentConversationsInline).toBe(false);
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
  expect(result.data).toMatchObject({
    inline: false,
    maxInlineChars: Number(SMALL_CAP),
  });
}, 60_000);

it("renders nothing for a non-owner-private destination even when the history is oversize", async () => {
  const result = await withInlineCap(SMALL_CAP, async () =>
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

it("derives the limit from every reachable planner window and never widens it for an undeclared one", async () => {
  const handler = async () => "";
  fixture.runtime.registerModel(
    ModelType.ACTION_PLANNER,
    handler,
    "declared-window",
    0,
    { contextWindowTokens: 100 },
  );
  // 20% of 100 tokens at 3.5 chars per estimated token.
  expect(resolveRecentConversationsMaxInlineChars(fixture.runtime)).toBe(70);
  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await currentTurn(),
    emptyState,
  );
  expect(result.values?.recentConversationsInline).toBe(false);
  for (const body of BODIES) expect(result.text).not.toContain(body);

  await withInlineCap("5000", async () => {
    // An explicit operator setting wins over the declared window.
    expect(resolveRecentConversationsMaxInlineChars(fixture.runtime)).toBe(
      5000,
    );
  });

  // A reachable fallback model with no declared window falls back to the default.
  fixture.runtime.registerModel(
    ModelType.TEXT_LARGE,
    handler,
    "unknown-window",
  );
  expect(resolveRecentConversationsMaxInlineChars(fixture.runtime)).toBe(
    DEFAULT_RECENT_CONVERSATIONS_MAX_INLINE_CHARS,
  );
}, 60_000);
