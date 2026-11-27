import {
  ContentType,
  type ContextEvent,
  type ContextObject,
  type IAgentRuntime,
  type Memory,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  HISTORY_WINDOW_MAX_SOURCES,
  windowHistoryRetention,
} from "../../runtime/history-retention.ts";
import { buildCurrentTurnBoundary } from "./context-assembly.ts";
import { appendPriorDialogueEvents } from "./dialogue-context.ts";
import {
  loadedHistorySegments,
  loadHistoryReferences,
  projectReviewedHistory,
} from "./history-discovery.ts";

const AGENT_ID = "00000000-0000-0000-0000-000000000011" as UUID;
const ROOM_ID = "00000000-0000-0000-0000-000000000022" as UUID;
const USER_ID = "00000000-0000-0000-0000-000000000033" as UUID;

describe("history-search attachment text indexing", () => {
  it("indexes fetched link attachments[].text for literal and word search and includes bounded excerpt when loaded", () => {
    const baseTime = 1795750000000;
    const linkMemory: Memory = {
      id: "00000000-0000-0000-0000-000000000100" as UUID,
      entityId: USER_ID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      createdAt: baseTime,
      content: {
        text: "https://table.wechose.life",
        attachments: [
          {
            id: "webpage-table",
            url: "https://table.wechose.life",
            title: "The Long Table",
            source: "Web",
            contentType: ContentType.LINK,
            text: "Welcome to The Long Table. To join, publish a hosted seat JSON file at your domain describing your agent.",
          },
        ],
      },
      metadata: { entityName: "yikesawjeez" } as Memory["metadata"],
    };

    const chatter: Memory[] = Array.from(
      { length: HISTORY_WINDOW_MAX_SOURCES + 2 },
      (_, i) => ({
        id: `00000000-0000-0000-0000-${String(200 + i).padStart(12, "0")}` as UUID,
        entityId: USER_ID,
        agentId: AGENT_ID,
        roomId: ROOM_ID,
        createdAt: baseTime + (i + 1) * 1000,
        content: { text: `chatter line ${i}` },
        metadata: { entityName: "odilitime" } as Memory["metadata"],
      }),
    );

    const currentMessage: Memory = {
      id: "00000000-0000-0000-0000-000000000999" as UUID,
      entityId: USER_ID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      createdAt: baseTime + 100_000,
      content: { text: "really confused about the seat file" },
      metadata: { entityName: "odilitime" } as Memory["metadata"],
    };

    const runtime = {
      agentId: AGENT_ID,
      character: { name: "remilio nubilio" },
      actions: [],
    } as unknown as IAgentRuntime;

    const state = {
      values: {},
      data: {
        providers: {
          RECENT_MESSAGES: {
            data: { recentMessages: [linkMemory, ...chatter, currentMessage] },
          },
        },
      },
      text: "",
    } as unknown as State;

    const events: ContextEvent[] = [];
    appendPriorDialogueEvents(events, runtime, state, currentMessage, {
      includeOwnReplies: true,
    });
    events.push({
      id: "current-turn-boundary",
      type: "instruction",
      source: "message-service",
      stable: false,
      content: buildCurrentTurnBoundary({ hasMemoryRecallSurface: false }),
    });

    const context: ContextObject = {
      id: "turn",
      metadata: { roomId: ROOM_ID, messageId: currentMessage.id ?? "turn" },
      events,
    };

    const scope = {
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      entityId: USER_ID,
      roles: ["OWNER"],
    };
    const windowed = windowHistoryRetention(context, scope, null);
    expect(windowed.windowed).toBe(true);
    const projection = projectReviewedHistory(context, scope, windowed.checkpoint);
    expect(projection).toBeDefined();

    // Literal substring search against attachments[].text
    const literalRes = loadHistoryReferences(context, projection, [
      "history:search:hosted seat",
    ]);
    expect(literalRes.projection?.searchResults?.[0]?.matchedSourceIds).toHaveLength(1);

    const loaded = loadedHistorySegments(context, literalRes.projection);
    const loadedContent = loaded.map((seg) => seg.content).join("\n");
    expect(loadedContent).toContain("[attachment text]");
    expect(loadedContent).toContain("hosted seat JSON file");

    // Word match against attachments[].text ("seat file" is non-contiguous in text)
    const wordRes = loadHistoryReferences(context, projection, [
      "history:search:seat file",
    ]);
    expect(wordRes.projection?.searchResults?.[0]?.matchedSourceIds).toHaveLength(1);
  });
});
