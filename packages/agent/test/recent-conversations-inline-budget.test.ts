/** Runs the recent-conversations provider against real PGlite for an attested owner DM whose cross-room history exceeds the per-turn history budget: with a permitted reader only the newest bodies stay inline, the older ones are announced with the read contract that pages them back; without one every body stays inline. */
import {
  HISTORY_TURN_CHAR_BUDGET,
  memoryAction,
} from "@elizaos/plugin-assistant";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recentConversationsProvider } from "../src/providers/recent-conversations.ts";
import {
  emptyState,
  seedOwnerCrossRoomHistory,
} from "./fixtures/owner-cross-room-history.ts";

const OLDEST = "oldest-cross-room-marker";
const MIDDLE = "middle-cross-room-marker";
const NEWEST = "newest-cross-room-marker";
// Oldest first; each line is over half the per-turn budget, so only the
// newest fits inline.
const MARKERS = [OLDEST, MIDDLE, NEWEST];

let fixture: Awaited<ReturnType<typeof seedOwnerCrossRoomHistory>>;

beforeAll(async () => {
  fixture = await seedOwnerCrossRoomHistory(
    MARKERS.map(
      (marker) => `${marker} ${"n".repeat(HISTORY_TURN_CHAR_BUDGET / 2)}`,
    ),
  );
}, 180_000);

afterAll(async () => {
  if (fixture) await fixture.cleanup();
}, 120_000);

it("keeps the newest bodies inline within the history budget and pages the older ones back", async () => {
  const message = await fixture.currentTurn();
  await fixture.withMemoryAction(async () => {
    const result = await recentConversationsProvider.get(
      fixture.runtime,
      message,
      emptyState,
    );
    expect(result.text).toContain(NEWEST);
    expect(result.text).not.toContain(MIDDLE);
    expect(result.text).not.toContain(OLDEST);
    expect(result.text).toContain(
      "Stored conversations (newest 1 of 3 authorized messages):",
    );
    expect(result.text).toContain("2 older stored message(s) are not inline");
    expect(result.text).toContain(`roomId=${fixture.otherRoomId} messages=3`);
    expect(result.values).toMatchObject({
      recentConversationCount: 3,
      recentConversationInlineCount: 1,
    });

    // The planner's overflow form stays the body-free manifest.
    const manifest = result.overflowText ?? "";
    for (const marker of MARKERS) expect(manifest).not.toContain(marker);
    expect(manifest).toContain(`roomId=${fixture.otherRoomId} messages=3`);

    // The inline read contract, executed as written, returns the omitted bodies.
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
    const readText = JSON.stringify(read);
    for (const marker of MARKERS) expect(readText).toContain(marker);
  });
}, 60_000);

it("inlines every body past the budget when no reader can page them back", async () => {
  const result = await recentConversationsProvider.get(
    fixture.runtime,
    await fixture.currentTurn(),
    emptyState,
  );
  for (const marker of MARKERS) expect(result.text).toContain(marker);
  expect(result.text).toContain(
    "Stored conversations (complete authorized history):",
  );
  expect(result.overflowText).toBeUndefined();
  expect(result.values?.recentConversationInlineCount).toBe(3);
}, 60_000);
