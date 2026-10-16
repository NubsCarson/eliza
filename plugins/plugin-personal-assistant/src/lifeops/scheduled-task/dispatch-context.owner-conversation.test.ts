/**
 * The owner conversation is a declared context need: a check-in or follow-up
 * reads the bound direct chat unless its contextRequest opts out, and any
 * other task reads it only when its contextRequest asks for it.
 */

import type { IAgentRuntime, Memory } from "@elizaos/core";
import type { ScheduledTaskDispatchRecord } from "@elizaos/plugin-scheduling";
import { describe, expect, it, vi } from "vitest";
import { resolveScheduledTaskDispatchContext } from "./dispatch-context.js";

const AGENT_ID = "00000000-0000-0000-0000-000000000001";
const OWNER_ID = "00000000-0000-0000-0000-000000000002";
const ROOM_ID = "00000000-0000-0000-0000-000000000003";

function record(
  kind: ScheduledTaskDispatchRecord["kind"],
  contextRequest: ScheduledTaskDispatchRecord["contextRequest"],
): ScheduledTaskDispatchRecord {
  return {
    taskId: "conversation-task",
    kind,
    firedAtIso: "2026-08-09T15:00:00.000Z",
    channelKey: "telegram",
    intensity: "normal",
    promptInstructions: "Check in with the owner.",
    contextRequest,
    ownerVisible: true,
    metadata: {
      chatDeliveryBinding: {
        version: 1,
        source: "telegram",
        roomId: ROOM_ID,
        channelId: "owner-chat",
        audience: {
          kind: "direct",
          provenance: "canonical_room",
          ownerEntityId: OWNER_ID,
          agentEntityId: AGENT_ID,
          participantEntityIds: [AGENT_ID, OWNER_ID],
          membershipVersion: JSON.stringify([AGENT_ID, OWNER_ID].sort()),
        },
      },
    },
  };
}

function memory(entityId: string, text: string, createdAt: number): Memory {
  return {
    id: crypto.randomUUID(),
    agentId: AGENT_ID,
    entityId,
    roomId: ROOM_ID,
    createdAt,
    content: { text },
  } as Memory;
}

function runtime() {
  const getMemoriesByRoomIds = vi.fn(async () => [
    memory(AGENT_ID, "Brief and low pressure, then.", 2),
    memory(OWNER_ID, "I have a packed day.", 1),
  ]);
  return {
    getMemoriesByRoomIds,
    runtime: {
      agentId: AGENT_ID,
      getMemoriesByRoomIds,
      reportError: vi.fn(),
    } as unknown as IAgentRuntime,
  };
}

const CONVERSATION = [
  "Owner: I have a packed day.",
  "Assistant: Brief and low pressure, then.",
];

describe("owner conversation context", () => {
  it.each([
    // A check-in stored before the field existed declares nothing.
    ["a check-in with no context request", "checkin", undefined],
    [
      "a follow-up without the field",
      "followup",
      { includeEventPayload: false },
    ],
    [
      "a reminder that requests it",
      "reminder",
      { includeOwnerConversation: true },
    ],
  ] as const)(
    "reads the bound direct chat for %s",
    async (_label, kind, request) => {
      const fake = runtime();
      const context = await resolveScheduledTaskDispatchContext(
        fake.runtime,
        record(kind, request),
      );
      expect(context?.recentConversation).toEqual(CONVERSATION);
    },
  );

  it.each([
    ["a reminder with no context request", "reminder", undefined],
    [
      "a reminder without the field",
      "reminder",
      { includeEventPayload: false },
    ],
    [
      "a check-in that opts out",
      "checkin",
      { includeOwnerConversation: false },
    ],
  ] as const)("reads no conversation for %s", async (_label, kind, request) => {
    const fake = runtime();
    const context = await resolveScheduledTaskDispatchContext(
      fake.runtime,
      record(kind, request),
    );
    expect(context?.recentConversation).toBeUndefined();
    expect(fake.getMemoriesByRoomIds).not.toHaveBeenCalled();
  });
});
