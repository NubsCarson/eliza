/** Runs the recent-conversations provider against real PGlite for an attested owner DM: every authorized cross-room body is inline; with a permitted reader the result also declares a room manifest as overflowText, whose rooms the MEMORY action reads back in full. */
import { memoryAction } from "@elizaos/plugin-assistant";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recentConversationsProvider } from "../src/providers/recent-conversations.ts";
import {
  emptyState,
  seedOwnerCrossRoomHistory,
} from "./fixtures/owner-cross-room-history.ts";

const BODIES = [
  "the dentist moved to thursday at 4pm",
  "remember the blue folder is in the car",
];

let fixture: Awaited<ReturnType<typeof seedOwnerCrossRoomHistory>>;

beforeAll(async () => {
  fixture = await seedOwnerCrossRoomHistory(BODIES);
}, 180_000);

afterAll(async () => {
  if (fixture) await fixture.cleanup();
}, 120_000);

it("inlines every authorized cross-room body without a recall action", async () => {
  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await fixture.currentTurn(),
    emptyState,
  );
  for (const body of BODIES) expect(result.text).toContain(body);
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationCount).toBe(BODIES.length);
}, 60_000);

it("keeps every body inline and declares a room manifest that the recall action reads back", async () => {
  const message = await fixture.currentTurn();
  await fixture.withMemoryAction(async () => {
    const result = await recentConversationsProvider.get(
      fixture.runtime,
      message,
      emptyState,
    );
    for (const body of BODIES) expect(result.text).toContain(body);
    expect(result.text).toContain(`roomId=${fixture.otherRoomId}`);
    expect(result.values?.recentConversationCount).toBe(BODIES.length);

    // The manifest is complete and body-free: no seeded body, no partial
    // transcript, every room with its exact count.
    const manifest = result.overflowText ?? "";
    for (const body of BODIES) expect(manifest).not.toContain(body);
    expect(manifest).toContain(
      `roomId=${fixture.otherRoomId} messages=${BODIES.length}`,
    );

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
          roomId: fixture.otherRoomId,
          query: "",
          limit: 50,
        },
      },
    );
    expect(read).toMatchObject({ success: true });
    for (const body of BODIES) expect(JSON.stringify(read)).toContain(body);
  });
}, 60_000);
