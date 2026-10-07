/**
 * Real Calendar handler, executor and planner loop with queued model outputs:
 * a planned batch of Calendar changes advances on each applied receipt and
 * pays one evaluation after the batch, not one between its calls.
 */

import type { LifeOpsCalendarEvent } from "@elizaos/contracts";
import {
  type ActionResult,
  executePlannedToolCall,
  type IAgentRuntime,
  type Memory,
  ModelType,
  type PlannerRuntime,
  type PlannerToolCall,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  actionResultToPlannerToolResult,
  QUEUE_AUTO_ADVANCE_THOUGHT,
  runPlannerLoop,
} from "../../../plugin-assistant/src/runtime/planner-loop.ts";
import { createCalendarActionRunner } from "./calendar-handler.js";

const AGENT_ID = "00000000-0000-0000-0000-000000000601";
function event(externalId: string, title: string): LifeOpsCalendarEvent {
  return {
    id: `calendar-event-row-${externalId}`,
    externalId,
    agentId: AGENT_ID,
    provider: "eliza",
    side: "owner",
    grantId: "eliza-calendar",
    connectorAccountId: "eliza-calendar",
    calendarId: "primary",
    title,
    description: "",
    location: "",
    status: "confirmed",
    startAt: "2026-10-09T18:00:00.000Z",
    endAt: "2026-10-09T19:00:00.000Z",
    isAllDay: false,
    timezone: "America/New_York",
    htmlLink: null,
    conferenceLink: null,
    organizer: { self: true },
    attendees: [],
    metadata: { etag: '"eliza-1"', version: 1 },
    syncedAt: "2026-10-07T10:00:00.000Z",
    updatedAt: "2026-10-07T10:00:00.000Z",
  };
}

describe("Calendar results in a planned batch", () => {
  it("advances to the queued delete on the applied receipt without an evaluator call", async () => {
    // The liveProof shape: "delete the dentist event and the piano tuner
    // event" planned as one batch of two deletes.
    const events = [event("dentist", "Dentist"), event("piano", "Piano tuner")];
    const request = "delete the dentist event and the piano tuner event";
    const message = {
      id: "00000000-0000-0000-0000-000000000604",
      agentId: AGENT_ID,
      entityId: AGENT_ID,
      roomId: "00000000-0000-0000-0000-000000000603",
      createdAt: Date.parse("2026-10-07T10:00:00.000Z"),
      content: { text: request, source: "test" },
    } as Memory;
    const service = {
      getConditionalCalendarMutationTarget: vi.fn(
        async (_url: URL, target: { eventId: string }) =>
          events.find((item) => item.externalId === target.eventId) ?? null,
      ),
      deleteCalendarEvent: vi.fn(async () => undefined),
    };
    const action = createCalendarActionRunner({
      runTextModel: async () => null,
      runJsonModel: async () => null,
      recentConversationTexts: async () => [],
    });
    const runtime = {
      agentId: AGENT_ID,
      actions: [action],
      character: { name: "TestAgent" },
      getMemories: vi.fn(async () => []),
      getSetting: vi.fn(() => undefined),
      getService: (name: string) => (name === "calendar" ? service : null),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      reportError: vi.fn(),
    } as unknown as IAgentRuntime;
    const order: string[] = [];
    const results: ActionResult[] = [];
    const executeToolCall = vi.fn(async (call: PlannerToolCall) => {
      order.push(`tool:${call.id}`);
      const result = await executePlannedToolCall(
        runtime,
        {
          message,
          userRoles: ["OWNER"],
          activeContexts: ["calendar"],
          callback: async () => [],
        },
        call,
        { actions: [action] },
      );
      results.push(result);
      return actionResultToPlannerToolResult(result);
    });
    const remove = (id: string) => ({
      id,
      name: "CALENDAR",
      arguments: {
        subaction: "delete_event",
        details: {
          eventId: id,
          grantId: "eliza-calendar",
          calendarId: "primary",
        },
        eliza_turn_scope: "final",
      },
    });
    const useModel = vi
      .fn<PlannerRuntime["useModel"]>()
      .mockImplementation(async () => {
        throw new Error("Unexpected model call");
      })
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [remove("dentist"), remove("piano")],
      })
      .mockResolvedValueOnce(
        JSON.stringify({
          decision: "FINISH",
          success: true,
          thought: "Both applied delete receipts cover the request.",
          messageToUser: "deleted both.",
        }),
      );
    const recordingUseModel: PlannerRuntime["useModel"] = (type, ...rest) => {
      order.push(`model:${type}`);
      return useModel(type, ...rest);
    };
    const result = await runPlannerLoop({
      runtime: { useModel: recordingUseModel },
      context: {
        id: "calendar-batch",
        events: [
          {
            id: "user-request",
            type: "message",
            message: { role: "user", content: request },
          },
        ],
      },
      tools: [{ name: "CALENDAR", description: action.description }],
      executeToolCall,
    });
    expect(order).toEqual([
      `model:${ModelType.ACTION_PLANNER}`,
      "tool:dentist",
      "tool:piano",
      `model:${ModelType.RESPONSE_HANDLER}`,
    ]);
    expect(result.trajectory.evaluatorOutputs[0]).toMatchObject({
      decision: "NEXT_RECOMMENDED",
      thought: QUEUE_AUTO_ADVANCE_THOUGHT,
      recommendedToolCallId: "piano",
    });
    expect(service.deleteCalendarEvent).toHaveBeenCalledTimes(2);
    // The receipt settles the step; the reply is still the model's.
    for (const item of results) {
      expect(item).toMatchObject({
        success: true,
        transcriptVisibility: "internal",
        modelReplyRequired: true,
        effectReceipts: [{ outcome: "applied" }],
      });
      expect(item.turnComplete).toBeUndefined();
      expect(item).not.toHaveProperty("text");
    }
    expect(result.finalMessage).toBe("deleted both.");
  });
});
