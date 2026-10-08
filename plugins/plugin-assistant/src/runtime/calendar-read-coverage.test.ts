/** Verifies operation substitution, source provenance and future-window proof through real evaluation. */

import type {
  CalendarReadBinding,
  LifeOpsCalendarFeed,
} from "@elizaos/contracts";
import {
  AgentRuntime,
  type ContextObject,
  type EvaluatorOutput,
  type PlannerTrajectory,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { createCalendarActionRunner } from "../../../plugin-calendar/src/actions/calendar-handler.ts";
import { CalendarService } from "../../../plugin-calendar/src/service/CalendarService.ts";
import { calendarReadCoverage, runEvaluator } from "./evaluator.ts";

const requestedAt = Date.parse("2026-10-04T01:19:35Z");

function fixture() {
  const binding: CalendarReadBinding = {
    intentId: "intent:1",
    operation: "next_event",
    execution: "required",
    sourceMessageId: "request-now",
    roomId: "owner-room",
    actorId: "owner",
    requestedAt,
  };
  const context: ContextObject = {
    id: "request-now",
    metadata: {
      messageId: binding.sourceMessageId,
      roomId: binding.roomId,
      actorId: binding.actorId,
      calendarReadBindings: [binding],
    },
  };
  const trajectory: PlannerTrajectory = {
    context,
    outcomeIntents: ["Read the next calendar event"],
    steps: [
      {
        iteration: 1,
        toolCall: { id: "lookup-now", name: "CALENDAR_NEXT_EVENT", params: {} },
        result: {
          success: true,
          effectReceipts: [
            {
              receiptId: "next-current",
              operation: "calendar.event.next.read",
              resource: {
                kind: "calendar.next_event",
                id: "event-current",
                version: "current",
              },
              artifacts: [],
              idempotency: { key: "current-read", replayed: false },
              observedAt: "2026-10-04T01:19:36Z",
              outcome: "noop",
              reason: "Read only",
            },
          ],
          data: {
            replyContext: { domain: "calendar", scenario: "next_event" },
            timeReference: { asOf: "2026-10-04T01:19:36Z", timeZone: "UTC" },
            readScope: {
              selection: "next_event",
              timeMin: "2026-10-04T00:00:00Z",
              timeMax: "2026-11-04T00:00:00Z",
              exhaustive: false,
            },
            calendarFeedState: "complete",
            calendarSources: [
              { summary: "Selected Calendar", status: "fresh" },
            ],
            event: {
              id: "earliest",
              startAt: "2026-10-05T10:00:00Z",
              endAt: "2026-10-05T11:00:00Z",
            },
          },
        },
      },
    ],
    evaluatorOutputs: [],
    plannedQueue: [],
  };
  const output: EvaluatorOutput = {
    success: true,
    decision: "FINISH",
    thought: "The selected source returned its next event.",
    requestFullyCovered: true,
    outcomeCoverage: [
      {
        intentId: "intent:1",
        status: "completed",
        evidenceStepIds: ["step:1"],
      },
    ],
    messageToUser: "No upcoming events on any calendar.",
  };
  return { context, trajectory, output };
}

describe("request-bound Calendar read coverage", () => {
  it("uses the real empty NEXT producer's human channel without exposing its model instructions", async () => {
    const f = fixture();
    const runtime = new AgentRuntime({
      character: { name: "Real bounded NEXT", bio: [] },
      logLevel: "fatal",
    });
    const service = new CalendarService(runtime);
    const now = new Date("2026-10-04T01:19:36Z");
    const feed: LifeOpsCalendarFeed = {
      calendarId: "primary",
      events: [],
      source: "synced",
      state: "complete",
      sources: [
        {
          key: "private-source-key",
          summary: "Eliza Calendar",
          accessRole: "owner",
          visibility: "details",
          status: "fresh",
          syncedAt: now.toISOString(),
          error: null,
        },
      ],
      timeMin: "2026-10-03T07:00:00Z",
      timeMax: "2026-11-02T08:00:00Z",
      syncedAt: now.toISOString(),
    };
    vi.spyOn(service, "getCalendarFeed").mockResolvedValue(feed);
    const context = await service.getNextCalendarEventContext(
      new URL("http://localhost/"),
      { timeZone: "America/Los_Angeles" },
      now,
    );
    vi.spyOn(service, "getNextCalendarEventContext").mockResolvedValue(context);
    runtime.services.set(CalendarService.serviceType, [service]);
    const noModel = async () => {
      throw new Error("Unexpected producer model call");
    };
    const action = createCalendarActionRunner({
      runTextModel: noModel,
      runJsonModel: noModel,
      recentConversationTexts: async () => [],
    });
    const outcome = await action.handler(
      runtime,
      {
        id: "00000000-0000-0000-0000-000000000091",
        entityId: "00000000-0000-0000-0000-000000000092",
        roomId: "00000000-0000-0000-0000-000000000093",
        agentId: runtime.agentId,
        createdAt: requestedAt,
        content: { text: "Read my next Calendar event" },
      },
      undefined,
      {
        parameters: {
          subaction: "next_event",
          details: { timeZone: "America/Los_Angeles" },
        },
      },
    );
    if (!outcome || typeof outcome !== "object")
      throw new Error("Missing real producer result");
    const reply = outcome.data?.replyContext as Record<string, unknown>;
    expect(reply.facts).toContain("Report absence only");
    expect(reply.userFacingFacts).toBe(
      "No upcoming event was found in Eliza Calendar from Oct 3, 2026 to before Nov 2, 2026.",
    );
    const bindings = f.context.metadata
      ?.calendarReadBindings as CalendarReadBinding[];
    bindings[0].intentId = "intent:3";
    f.trajectory.outcomeIntents = [
      "Open Notes",
      "Read latest note",
      "Read next Calendar event",
    ];
    f.trajectory.steps = [
      {
        iteration: 1,
        toolCall: { id: "view", name: "VIEWS_SHOW", params: {} },
        result: {
          success: true,
          data: { navigation: { status: "delivered", label: "Notes" } },
        },
      },
      {
        iteration: 1,
        toolCall: { id: "next", name: "CALENDAR_NEXT_EVENT", params: {} },
        result: outcome,
      },
    ];
    f.output.outcomeCoverage = [1, 2, 3].map((i) => ({
      intentId: `intent:${i}`,
      status: "completed",
      evidenceStepIds: [`step:${i === 3 ? 2 : 1}`],
    }));
    f.output.messageToUser = `Opened Notes. Your latest (and only) note is titled "QA regression 1005-202247" and the body says: "The verification word is cobalt."\n\n${reply.userFacingFacts}`;
    const result = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(f.output) },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.success).toBe(true);
    expect(result.decision).toBe("FINISH");
    expect(result.messageToUser).toBe(f.output.messageToUser);
    expect(result.messageToUser).toContain(String(reply.userFacingFacts));
    for (const forbidden of [
      "Report absence",
      "do not generalize",
      "non-exhaustive",
      "private-source-key",
      "2026-10-03T07:00:00Z",
      "No upcoming events on any calendar",
    ])
      expect(result.messageToUser).not.toContain(forbidden);
  });
  it("preserves the existing false-condition verdict from a current successful Notes read", async () => {
    const f = fixture();
    const bindings = f.context.metadata
      ?.calendarReadBindings as CalendarReadBinding[];
    bindings[0].execution = "conditional";
    f.trajectory.outcomeIntents = [
      "If I have a note, read my next Calendar event",
    ];
    f.trajectory.steps[0].toolCall.name = "NOTES_LIST";
    f.trajectory.steps[0].result.data = {
      count: 0,
      total: 0,
      readOnlyOperation: true,
    };
    f.trajectory.steps[0].result.effectReceipts = [];
    f.output.messageToUser = "No note exists, so I skipped the Calendar read.";
    let calls = 0;
    const result = await runEvaluator({
      runtime: {
        useModel: async () => {
          calls++;
          return JSON.stringify(f.output);
        },
      },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.success).toBe(true);
    expect(result.requestFullyCovered).toBe(true);
    expect(result.messageToUser).toBe(f.output.messageToUser);
    expect(calls).toBe(1);
  });
  it("accepts the fresh next-event producer and its exclusive-window receipt", () => {
    const f = fixture();
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(true);
  });
  it("accepts the canonical dispatcher only for its explicit next_event discriminator", () => {
    const f = fixture();
    f.trajectory.steps[0].toolCall = {
      id: "next-parent",
      name: "CALENDAR",
      params: { action: "next_event" },
    };
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(true);
    f.trajectory.steps[0].toolCall.params = { action: "feed" };
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(false);
  });
  it.each(["sourceMessageId", "roomId", "actorId"])(
    "rejects a binding copied from another %s",
    (key) => {
      const f = fixture();
      const bindings = f.context.metadata
        ?.calendarReadBindings as CalendarReadBinding[];
      bindings[0][key as "sourceMessageId" | "roomId" | "actorId"] =
        "other-scope";
      expect(
        calendarReadCoverage(f.output, f.context, f.trajectory).verified,
      ).toBe(false);
    },
  );
  it("rejects a prior same-day snapshot, missing producer receipt and elapsed event", () => {
    for (const mutate of [
      (data: Record<string, unknown>) => {
        data.timeReference = { asOf: "2026-10-03T23:58:33Z" };
      },
      (data: Record<string, unknown>) => {
        data.event = {
          startAt: "2026-10-03T10:00:00Z",
          endAt: "2026-10-03T11:00:00Z",
        };
      },
      (data: Record<string, unknown>) => {
        data.readScope = {
          selection: "next_event",
          timeMin: "2026-10-04T00:00:00Z",
          timeMax: "2026-10-04T01:19:36Z",
          exhaustive: false,
        };
      },
      (data: Record<string, unknown>) => {
        data.calendarFeedState = "partial";
      },
    ]) {
      const f = fixture();
      mutate(f.trajectory.steps[0].result.data as Record<string, unknown>);
      expect(
        calendarReadCoverage(f.output, f.context, f.trajectory).verified,
      ).toBe(false);
    }
    const f = fixture();
    f.trajectory.steps[0].result.effectReceipts = [];
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(false);
  });
  it("still tells the owner the next event it found when one source is not fresh", async () => {
    const f = fixture();
    const data = f.trajectory.steps[0].result.data as Record<string, unknown>;
    data.calendarFeedState = "partial";
    data.calendarSources = [
      { summary: "Work", status: "fresh" },
      { summary: "Family", status: "stale" },
    ];
    data.replyContext = {
      domain: "calendar",
      scenario: "next_event",
      userFacingFacts:
        "Your next event is Design review on October 5 at 10:00.",
    };
    const model = evaluatorModel(f.output);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    // The model was told why the read is unconfirmed and what it did find.
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]).toContain(
      "step:1 (CALENDAR_NEXT_EVENT) ran but is not a complete, fresh",
    );
    expect(model.requests[1]).toContain(
      "Result fact: Your next event is Design review on October 5 at 10:00.",
    );
    // It repeated the unproven claim, so only the producer's facts ship:
    // unverified (a source is not fresh), but the found event is not hidden.
    expect(result.success).toBe(false);
    expect(result.messageToUser).toContain(
      "Your next event is Design review on October 5 at 10:00.",
    );
    expect(result.messageToUser).toContain("Family");
    expect(result.messageToUser).not.toContain(
      "No upcoming events on any calendar.",
    );
  });
  it("rejects a feed substituted for next_event even with a copied next-event receipt", () => {
    const f = fixture();
    f.trajectory.steps[0].toolCall.name = "CALENDAR_FEED";
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(false);
  });
  it("only accepts a cited current next-event step, not an unrelated success", () => {
    const f = fixture();
    f.trajectory.steps.push(structuredClone(f.trajectory.steps[0]));
    f.trajectory.steps[0].toolCall.name = "NOTES_LIST";
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(false);
    const coverage = f.output.outcomeCoverage?.[0];
    if (!coverage) throw new Error("Missing coverage fixture");
    coverage.evidenceStepIds = ["step:2"];
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(true);
  });
  it("preserves the captured scoped empty-result reply and its unrelated note content", async () => {
    const f = fixture();
    const data = f.trajectory.steps[0].result.data;
    if (!data) throw new Error("Missing result fixture");
    data.event = null;
    data.timeReference = {
      asOf: "2026-10-06T02:49:45Z",
      timeZone: "America/Los_Angeles",
    };
    data.readScope = {
      selection: "next_event",
      timeMin: "2026-10-05T07:00:00Z",
      timeMax: "2026-11-04T08:00:00Z",
      exhaustive: false,
    };
    data.calendarSources = [{ summary: "Eliza Calendar", status: "fresh" }];
    f.output.messageToUser =
      'Opened Notes. Your latest (and only) note is titled "QA regression 1005-202247" and the body says: "The verification word is cobalt."\n\nNext calendar event: none found in Eliza Calendar over the next ~30 days (checked through Nov 3).';
    const result = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(f.output) },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.success).toBe(true);
    expect(result.requestFullyCovered).toBe(true);
    expect(result.decision).toBe("FINISH");
    expect(result.messageToUser).toBe(f.output.messageToUser);
  });

  it.each(["stale", "missing-receipt", "invalid-window", "missing-coverage"])(
    "rejects an empty next-event result with %s evidence",
    (kind) => {
      const f = fixture();
      const result = f.trajectory.steps[0].result;
      const data = result.data as Record<string, unknown>;
      data.event = null;
      if (kind === "stale")
        data.calendarSources = [{ summary: "Calendar", status: "stale" }];
      if (kind === "missing-receipt") result.effectReceipts = [];
      if (kind === "invalid-window")
        data.readScope = {
          selection: "next_event",
          timeMin: "bad",
          timeMax: "bad",
          exhaustive: false,
        };
      if (kind === "missing-coverage")
        data.readScope = {
          selection: "next_event",
          timeMin: "2026-10-04T00:00:00Z",
          timeMax: "2026-11-04T00:00:00Z",
        };
      expect(
        calendarReadCoverage(f.output, f.context, f.trajectory).verified,
      ).toBe(false);
    },
  );

  it("rejects a bounded agenda substituted for a next-event read after one fact-bearing review", async () => {
    const f = fixture();
    f.trajectory.steps[0].toolCall.name = "CALENDAR_FEED";
    f.trajectory.steps[0].result.data = {
      replyContext: {
        domain: "calendar",
        scenario: "feed_results",
        context: {
          selection: "bounded_agenda",
          nextEventLookupPerformed: false,
        },
      },
    };
    let calls = 0;
    const result = await runEvaluator({
      runtime: {
        useModel: async () => {
          calls++;
          return JSON.stringify(f.output);
        },
      },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.success).toBe(false);
    expect(result.requestFullyCovered).toBe(false);
    expect(result.decision).toBe("FINISH");
    expect(result.messageToUser ?? "").not.toContain(
      "No upcoming events on any calendar.",
    );
    // One tool-free review call with the facts; no loop. The model repeated
    // the claim, and this turn has no producer fact and no committed change
    // to report, so the reply says the read was not confirmed: an empty one
    // would be filled with the agenda text that was just withheld.
    expect(calls).toBe(2);
    expect(result.messageToUser).toBe(
      "I couldn't confirm that Calendar request.",
    );
  });
  it("resolves an intent cited by its rendered text to that intent's ID", async () => {
    const f = fixture();
    const [entry] = f.output.outcomeCoverage ?? [];
    if (!entry) throw new Error("Missing coverage fixture");
    f.output.outcomeCoverage = [
      { ...entry, intentId: "Read the next calendar event" },
    ];
    f.output.messageToUser = "Your next event starts October 5 at 10:00.";
    const model = evaluatorModel(f.output as Record<string, unknown>);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(model.requests).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(result.outcomeCoverage?.[0]?.intentId).toBe("intent:1");
    expect(result.messageToUser).toBe(f.output.messageToUser);
  });
  it("leaves intent text that names more than one intent unresolved", async () => {
    const f = fixture();
    f.trajectory.outcomeIntents = ["Read my calendar", "Read my calendar"];
    f.output.outcomeCoverage = [
      {
        intentId: "Read my calendar",
        status: "completed",
        evidenceStepIds: ["step:1"],
      },
    ];
    const model = evaluatorModel(f.output as Record<string, unknown>);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.outcomeCoverage?.[0]?.intentId).toBe("Read my calendar");
    expect(result.success).toBe(false);
    expect(model.requests).toHaveLength(2);
  });
  it("leaves unrelated legacy requests without bindings unchanged", () => {
    const f = fixture();
    if (!f.context.metadata) throw new Error("Missing metadata fixture");
    delete f.context.metadata.calendarReadBindings;
    f.trajectory.steps[0].toolCall.name = "NOTES_LIST";
    expect(
      calendarReadCoverage(f.output, f.context, f.trajectory).verified,
    ).toBe(true);
  });
  it.each([
    ["One line", ""],
    ["Heading", "\nBody"],
    ["  Heading ", "\n\nBody  \n"],
  ])(
    "preserves exact Notes content when Calendar remains unverified: %j",
    async (title, body) => {
      const f = fixture();
      f.trajectory.outcomeIntents = [
        ...(f.trajectory.outcomeIntents ?? []),
        "Read the saved note",
      ];
      f.trajectory.steps[0].toolCall.name = "CALENDAR_FEED";
      f.trajectory.steps[0].result.data = {
        replyContext: {
          domain: "calendar",
          scenario: "feed_results",
          userFacingFacts: "Only the checked Calendar window was read.",
          context: {
            asOf: "2026-10-04T01:19:36Z",
            selection: "bounded_agenda",
          },
        },
      };
      f.trajectory.steps.push({
        iteration: 1,
        toolCall: { id: "note", name: "NOTES_GET", params: {} },
        result: { success: true, data: { note: { title, body } } },
      });
      f.output.outcomeCoverage?.push({
        intentId: "intent:2",
        status: "completed",
        evidenceStepIds: ["step:2"],
      });
      const model = vi.fn(async () => JSON.stringify(f.output));
      const result = await runEvaluator({
        runtime: { useModel: model },
        context: f.context,
        trajectory: f.trajectory,
      });
      expect(result.success).toBe(false);
      expect(result.requestFullyCovered).toBe(false);
      // The model repeated the unproven claim after the one fact-bearing
      // review, so only producer facts ship: the note bytes stay exact and no
      // fixed copy is appended.
      expect(result.messageToUser).toBe(
        `Only the checked Calendar window was read. ${title}${body}`,
      );
      expect(result.outcomeCoverage?.[0].status).toBe("blocked");
      expect(result.outcomeCoverage?.[1].status).toBe("completed");
      expect(model).toHaveBeenCalledTimes(2);
    },
  );
  it("replaces unsupported prose with cited current Notes/navigation and bounded Calendar facts", async () => {
    const f = fixture();
    const bindings = f.context.metadata
      ?.calendarReadBindings as CalendarReadBinding[];
    bindings[0].intentId = "intent:3";
    f.trajectory.outcomeIntents = [
      "Open Notes",
      "Read latest note",
      "Read next Calendar event",
    ];
    f.trajectory.steps = [
      {
        iteration: 1,
        toolCall: { id: "open", name: "VIEWS_SHOW", params: {} },
        result: {
          success: true,
          data: { navigation: { status: "delivered", label: "Notes" } },
        },
      },
      {
        iteration: 1,
        toolCall: { id: "notes", name: "NOTES_LIST", params: {} },
        result: {
          success: true,
          data: { total: 0, filterApplied: false, lookupMode: "all" },
        },
      },
      {
        iteration: 1,
        toolCall: { id: "feed", name: "CALENDAR_FEED", params: {} },
        result: {
          success: true,
          data: {
            replyContext: {
              domain: "calendar",
              scenario: "feed_results",
              facts: "INTERNAL MODEL GUIDANCE",
              userFacingFacts:
                "No events from October 3 through October 10, inclusive.",
              context: {
                asOf: "2026-10-04T01:19:36Z",
                selection: "bounded_agenda",
              },
            },
          },
        },
      },
      {
        iteration: 1,
        toolCall: { id: "unrelated", name: "WRITE", params: {} },
        result: {
          success: true,
          verifiedUserFacing: true,
          userFacingText: "An unrelated mutation completed.",
        },
      },
    ];
    f.output.outcomeCoverage = [1, 2, 3].map((i) => ({
      intentId: `intent:${i}`,
      status: "completed",
      evidenceStepIds: [`step:${i}`],
    }));
    const result = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(f.output) },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result.messageToUser).toContain("Notes view is open.");
    expect(result.messageToUser).toContain("No notes exist in Notes.");
    expect(result.messageToUser).toContain("October 3 through October 10");
    expect(result.messageToUser).not.toContain(
      "No upcoming events on any calendar.",
    );
    expect(result.messageToUser).not.toContain("unrelated mutation");
    expect(result.outcomeCoverage?.[2].status).toBe("blocked");
    expect(result.outcomeCoverage?.[0].status).toBe("completed");
    // Even a successful cited read cannot turn a prior snapshot into fresh facts.
    const data = f.trajectory.steps[2].result.data as Record<string, unknown>;
    data.replyContext = {
      domain: "calendar",
      scenario: "feed_results",
      facts: "STALE SAME-DAY FACT",
      userFacingFacts: "STALE SAME-DAY FACT",
      context: { asOf: "2026-10-03T23:58:33Z", selection: "bounded_agenda" },
    };
    const stale = await runEvaluator({
      runtime: { useModel: async () => JSON.stringify(f.output) },
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(stale.messageToUser).not.toContain("STALE SAME-DAY FACT");
    expect(stale.messageToUser).toContain("Notes view is open.");
  });
});

/**
 * Live 2026-10-07 08:30Z (API room, trajectory step-1791361785273-19ihr5):
 * "nvm take the car inspection off my calendar". Stage 1 bound intent:1
 * ("find …") to search_events; the planner searched, loaded the delete tool
 * and deleted the event (applied, durable receipt). The evaluator answered
 * "done — car inspection is off the calendar." but cited its intents by their
 * rendered text instead of `intent:N`, so read coverage found no entry for
 * intent:1 and the guard replaced the reply with a canned sentence that
 * contradicted the applied delete.
 */
const liveRequestedAt = Date.parse("2026-10-07T08:29:45.273Z");
const carInspectionId =
  "agent:eliza:owner:grant:eliza-calendar:calendar:primary:event-3c0377a4";
const liveIntents = [
  "find the car inspection event on friday oct 9",
  "delete the car inspection event it points at",
];

function calendarEvent(id: string, title: string) {
  return {
    id,
    title,
    startAt: "2026-10-09T19:00:00.000Z",
    endAt: "2026-10-09T20:00:00.000Z",
  };
}

function liveDeleteFixture() {
  const binding: CalendarReadBinding = {
    intentId: "intent:1",
    operation: "search_events",
    execution: "required",
    sourceMessageId: "nvm-request",
    roomId: "api-room",
    actorId: "owner",
    requestedAt: liveRequestedAt,
  };
  const context: ContextObject = {
    id: "nvm-request",
    metadata: {
      messageId: binding.sourceMessageId,
      roomId: binding.roomId,
      actorId: binding.actorId,
      calendarReadBindings: [binding],
    },
  };
  const trajectory: PlannerTrajectory = {
    context,
    outcomeIntents: liveIntents,
    steps: [
      {
        iteration: 1,
        toolCall: {
          id: "a1041f048",
          name: "CALENDAR_SEARCH_EVENTS",
          params: { query: "car inspection" },
        },
        result: {
          success: true,
          transcriptVisibility: "internal",
          modelReplyRequired: true,
          effectReceipts: [
            {
              receiptId: "calendar-feed-read-receipt-v1:6562",
              operation: "calendar.event.search",
              resource: {
                kind: "calendar.feed",
                id: "calendar-feed-resource-v1:06df",
                version: "calendar-feed-version-v1:a292",
              },
              artifacts: [],
              idempotency: { key: null, replayed: false },
              observedAt: "2026-10-07T08:29:47.857Z",
              outcome: "noop",
              reason:
                "The operation read an authoritative calendar snapshot without changing it.",
            },
          ],
          data: {
            events: [calendarEvent(carInspectionId, "car inspection")],
            state: "complete",
            query: "car inspection",
            replyContext: {
              domain: "calendar",
              scenario: "search_results",
              facts:
                "Your matching calendar event is **car inspection** (Oct 9, 3:00 PM).",
            },
          },
        },
      },
      {
        iteration: 2,
        toolCall: {
          id: "discover",
          name: "DISCOVER_ACTIONS",
          params: { query: "delete calendar event" },
        },
        result: {
          success: true,
          transcriptVisibility: "internal",
          data: {
            readOnlyOperation: true,
            loadedTools: ["CALENDAR_DELETE_EVENT"],
          },
        },
      },
      {
        iteration: 3,
        toolCall: {
          id: "delete",
          name: "CALENDAR_DELETE_EVENT",
          params: { targetKind: "eventId", target: "event-3c0377a4" },
        },
        result: {
          success: true,
          transcriptVisibility: "internal",
          modelReplyRequired: true,
          effectReceipts: [
            {
              receiptId: "calendar-event-mutation-receipt-v1:662f",
              operation: "calendar.event.delete",
              resource: {
                kind: "calendar.event",
                id: carInspectionId,
                version: 'deleted:"eliza-1"',
              },
              artifacts: [],
              idempotency: {
                key: "calendar-local-operation-v1:0976",
                replayed: false,
              },
              observedAt: "2026-10-07T08:29:51.125Z",
              outcome: "applied",
              commit: {
                kind: "durable",
                id: carInspectionId,
                committedAt: "2026-10-07T08:29:51.125Z",
              },
            },
          ],
          data: {
            deleted: true,
            targetEvent: calendarEvent(carInspectionId, "car inspection"),
            replyContext: {
              domain: "calendar",
              scenario: "delete_event_completed",
              facts: "Deleted “car inspection” from your calendar.",
            },
          },
        },
      },
    ],
    archivedSteps: [],
    evaluatorOutputs: [],
    plannedQueue: [],
  };
  // The exact live evaluator verdict, including its text-valued intent IDs.
  const output = {
    thought:
      "I located the Friday, Oct 9 'car inspection' event in step:1, then deleted it successfully in step:3 (deleted=true, applied receipt).",
    success: true,
    decision: "FINISH",
    requestFullyCovered: true,
    outcomeCoverage: [
      {
        intentId: liveIntents[0],
        status: "completed",
        evidenceStepIds: ["step:1"],
      },
      {
        intentId: liveIntents[1],
        status: "completed",
        evidenceStepIds: ["step:3"],
      },
    ],
    messageToUser: "done — car inspection is off the calendar.",
    replyEffectStatus: "applied",
    effectReceiptIds: ["calendar-event-mutation-receipt-v1:662f"],
  } satisfies Record<string, unknown>;
  return { context, trajectory, output };
}

function evaluatorModel(...responses: Record<string, unknown>[]) {
  const requests: string[] = [];
  return {
    requests,
    runtime: {
      useModel: async (_type: unknown, request: unknown) => {
        const messages = (request as { messages?: { content: unknown }[] })
          .messages;
        requests.push(String(messages?.at(-1)?.content ?? ""));
        const next = responses[Math.min(requests.length, responses.length) - 1];
        return JSON.stringify(next);
      },
    },
  };
}

describe("Calendar read coverage around applied Calendar changes", () => {
  it("keeps the live car-inspection delete reply: the search only located the deleted event", async () => {
    const f = liveDeleteFixture();
    const model = evaluatorModel(f.output);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(result).toMatchObject({
      success: true,
      decision: "FINISH",
      requestFullyCovered: true,
      messageToUser: "done — car inspection is off the calendar.",
      effectReceiptIds: ["calendar-event-mutation-receipt-v1:662f"],
    });
    // The rendered intent label resolves to its runtime ID.
    expect(result.outcomeCoverage?.map((entry) => entry.intentId)).toEqual([
      "intent:1",
      "intent:2",
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it("accepts the locating search even when the evaluator cites only the delete for it", () => {
    const f = liveDeleteFixture();
    const output = {
      ...(f.output as unknown as EvaluatorOutput),
      outcomeCoverage: [
        {
          intentId: "intent:1",
          status: "completed" as const,
          evidenceStepIds: ["step:3"],
        },
        {
          intentId: "intent:2",
          status: "completed" as const,
          evidenceStepIds: ["step:3"],
        },
      ],
    };
    expect(calendarReadCoverage(output, f.context, f.trajectory).verified).toBe(
      true,
    );
  });

  it.each([
    [
      "the change targeted a different event",
      (f: ReturnType<typeof liveDeleteFixture>) => {
        const receipt = f.trajectory.steps[2].result?.effectReceipts?.[0];
        if (!receipt) throw new Error("Missing receipt fixture");
        Object.assign(receipt, {
          resource: { ...receipt.resource, id: "another-event" },
        });
      },
    ],
    [
      "the change was not applied",
      (f: ReturnType<typeof liveDeleteFixture>) => {
        const receipt = f.trajectory.steps[2].result?.effectReceipts?.[0];
        if (!receipt) throw new Error("Missing receipt fixture");
        Object.assign(receipt, { outcome: "noop", reason: "Nothing changed" });
        delete (receipt as { commit?: unknown }).commit;
      },
    ],
    [
      "the read was not the bound operation",
      (f: ReturnType<typeof liveDeleteFixture>) => {
        const bindings = f.context.metadata
          ?.calendarReadBindings as CalendarReadBinding[];
        bindings[0].operation = "feed";
      },
    ],
  ])(
    "does not treat a read as the change's locator when %s",
    (_label, mutate) => {
      const f = liveDeleteFixture();
      mutate(f);
      const output = {
        ...(f.output as unknown as EvaluatorOutput),
        outcomeCoverage: [
          {
            intentId: "intent:1",
            status: "completed" as const,
            evidenceStepIds: ["step:3"],
          },
          {
            intentId: "intent:2",
            status: "completed" as const,
            evidenceStepIds: ["step:3"],
          },
        ],
      };
      expect(
        calendarReadCoverage(output, f.context, f.trajectory).verified,
      ).toBe(false);
    },
  );

  it.each([
    ["nothing", []],
    ["an unrelated step", ["step:2"]],
  ])(
    "does not confirm a lone bound read whose own coverage cites %s from the locating pair",
    (_label, evidenceStepIds) => {
      const f = liveDeleteFixture();
      const output = {
        ...(f.output as unknown as EvaluatorOutput),
        outcomeCoverage: [
          {
            intentId: "intent:1",
            status: "completed" as const,
            evidenceStepIds,
          },
          {
            intentId: "intent:2",
            status: "completed" as const,
            evidenceStepIds: ["step:3"],
          },
        ],
      };
      expect(calendarReadCoverage(output, f.context, f.trajectory)).toEqual({
        verified: false,
        unverifiedIntentIds: ["intent:1"],
      });
    },
  );

  it.each([
    ["the delete", ["step:2"]],
    ["nothing", []],
  ])(
    "lets one locating search confirm only one of two search_events intents (second cites %s)",
    (_label, evidenceStepIds) => {
      const f = twoSearchBindingsFixture();
      const output = {
        ...(f.output as unknown as EvaluatorOutput),
        outcomeCoverage: [
          ...(f.output.outcomeCoverage ?? []).slice(0, 2),
          {
            intentId: "intent:3",
            status: "completed" as const,
            evidenceStepIds,
          },
        ],
      };
      expect(calendarReadCoverage(output, f.context, f.trajectory)).toEqual({
        verified: false,
        unverifiedIntentIds: ["intent:3"],
      });
    },
  );

  it("does not ship a second search_events claim the one locating search never ran", async () => {
    const f = twoSearchBindingsFixture();
    const honest = {
      thought: "Only the car inspection search and delete ran.",
      success: false,
      decision: "FINISH",
      requestFullyCovered: false,
      outcomeCoverage: [
        {
          intentId: "intent:1",
          status: "completed",
          evidenceStepIds: ["step:1"],
        },
        {
          intentId: "intent:2",
          status: "completed",
          evidenceStepIds: ["step:2"],
        },
        { intentId: "intent:3", status: "blocked", evidenceStepIds: [] },
      ],
      messageToUser:
        "car inspection is deleted. i haven't looked up the dentist appointment yet.",
      replyEffectStatus: "applied",
      effectReceiptIds: ["calendar-event-mutation-receipt-v1:662f"],
    };
    const model = evaluatorModel(f.output, honest);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(model.requests).toHaveLength(2);
    const review = model.requests[1];
    expect(review).toContain("intent:3 (find my dentist appointment");
    // The car-inspection search is not offered as the dentist lookup's proof.
    expect(review).not.toContain("confirms it but was not cited");
    expect(review).toContain("search_events is also bound for intent:1");
    expect(result.success).toBe(false);
    expect(result.messageToUser).toBe(honest.messageToUser);
    expect(result.outcomeCoverage?.[2]?.status).toBe("blocked");
  });

  it("gives the model what was and was not confirmed, then delivers its own honest reply", async () => {
    const f = liveDeleteFixture();
    // The turn deleted the event but never ran the requested next-event read.
    const bindings = f.context.metadata
      ?.calendarReadBindings as CalendarReadBinding[];
    bindings[0].operation = "next_event";
    f.trajectory.outcomeIntents = [
      "tell me my next event",
      "delete the car inspection event",
    ];
    f.trajectory.steps = [f.trajectory.steps[2]];
    const fabricated = {
      ...f.output,
      outcomeCoverage: [1, 2].map((i) => ({
        intentId: `intent:${i}`,
        status: "completed",
        evidenceStepIds: ["step:1"],
      })),
      messageToUser:
        "deleted the car inspection. your next event is the dentist at 3pm.",
    };
    const honest = {
      thought: "Only the delete is confirmed.",
      success: false,
      decision: "FINISH",
      requestFullyCovered: false,
      outcomeCoverage: [
        { intentId: "intent:1", status: "blocked", evidenceStepIds: [] },
        {
          intentId: "intent:2",
          status: "completed",
          evidenceStepIds: ["step:1"],
        },
      ],
      messageToUser:
        "car inspection is deleted. i didn't check your next event yet.",
      replyEffectStatus: "applied",
      effectReceiptIds: ["calendar-event-mutation-receipt-v1:662f"],
    };
    const model = evaluatorModel(fabricated, honest);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(model.requests).toHaveLength(2);
    // The second request carries the runtime-checked facts, not a reply.
    const review = model.requests[1];
    expect(review).toContain("intent:1");
    expect(review).toContain("CALENDAR_NEXT_EVENT");
    expect(review).toContain("step:1 CALENDAR_DELETE_EVENT");
    expect(review).toContain("calendar.event.delete");
    expect(model.requests[0]).not.toContain("CALENDAR_NEXT_EVENT");
    expect(result.success).toBe(false);
    expect(result.decision).toBe("FINISH");
    expect(result.messageToUser).toBe(honest.messageToUser);
    expect(result.outcomeCoverage?.[1]?.status).toBe("completed");
  });

  it("never ships the unverified claim when the model repeats it after the facts", async () => {
    const f = liveDeleteFixture();
    const bindings = f.context.metadata
      ?.calendarReadBindings as CalendarReadBinding[];
    bindings[0].operation = "next_event";
    f.trajectory.steps = [f.trajectory.steps[2]];
    const fabricated = {
      ...f.output,
      outcomeCoverage: [1, 2].map((i) => ({
        intentId: `intent:${i}`,
        status: "completed",
        evidenceStepIds: ["step:1"],
      })),
      messageToUser: "your next event is the dentist at 3pm.",
    };
    const model = evaluatorModel(fabricated);
    const result = await runEvaluator({
      runtime: model.runtime,
      context: f.context,
      trajectory: f.trajectory,
    });
    expect(model.requests).toHaveLength(2);
    expect(result.success).toBe(false);
    expect(result.requestFullyCovered).toBe(false);
    expect(result.decision).toBe("FINISH");
    expect(result.messageToUser ?? "").not.toContain("dentist");
    // The applied delete is reported from its own result text; no fixed
    // sentence may contradict it.
    expect(result.messageToUser).toBeUndefined();
    expect(result.outcomeCoverage?.[0]?.status).toBe("blocked");
  });

  it.each([
    [
      "still marks the read completed",
      [
        {
          intentId: "intent:1",
          status: "completed",
          evidenceStepIds: ["step:1"],
        },
        {
          intentId: "intent:2",
          status: "completed",
          evidenceStepIds: ["step:1"],
        },
      ],
    ],
    [
      "omits the read",
      [
        {
          intentId: "intent:2",
          status: "completed",
          evidenceStepIds: ["step:1"],
        },
      ],
    ],
  ])(
    "never ships the claim when the review answer repeats it under success=false and %s",
    async (_label, outcomeCoverage) => {
      const f = liveDeleteFixture();
      const bindings = f.context.metadata
        ?.calendarReadBindings as CalendarReadBinding[];
      bindings[0].operation = "next_event";
      f.trajectory.steps = [f.trajectory.steps[2]];
      const fabricated = {
        ...f.output,
        outcomeCoverage: [1, 2].map((i) => ({
          intentId: `intent:${i}`,
          status: "completed",
          evidenceStepIds: ["step:1"],
        })),
        messageToUser:
          "deleted the car inspection. your next event is the dentist at 3pm.",
      };
      const repeated = {
        ...fabricated,
        success: false,
        requestFullyCovered: false,
        outcomeCoverage,
        messageToUser:
          "deleted the car inspection. your next event is the dentist at 3pm (couldn't fully confirm).",
      };
      const model = evaluatorModel(fabricated, repeated);
      const result = await runEvaluator({
        runtime: model.runtime,
        context: f.context,
        trajectory: f.trajectory,
      });
      expect(model.requests).toHaveLength(2);
      expect(result.success).toBe(false);
      expect(result.decision).toBe("FINISH");
      expect(result.messageToUser ?? "").not.toContain("dentist");
      expect(
        result.outcomeCoverage?.find((entry) => entry.intentId === "intent:1")
          ?.status ?? "blocked",
      ).toBe("blocked");
    },
  );
});

/**
 * Reviewer repro: two intents are bound to search_events, but only the car
 * inspection search ran before the applied delete. That locating pair proves
 * at most one of them.
 */
function twoSearchBindingsFixture() {
  const f = liveDeleteFixture();
  const metadata = f.context.metadata;
  if (!metadata) throw new Error("Missing metadata fixture");
  const [binding] = metadata.calendarReadBindings as CalendarReadBinding[];
  if (!binding) throw new Error("Missing binding fixture");
  metadata.calendarReadBindings = [
    binding,
    { ...binding, intentId: "intent:3" },
  ];
  f.trajectory.outcomeIntents = [
    "find the car inspection event",
    "delete the car inspection event",
    "find my dentist appointment and tell me when it is",
  ];
  f.trajectory.steps = [f.trajectory.steps[0], f.trajectory.steps[2]];
  const output = {
    ...f.output,
    outcomeCoverage: [
      {
        intentId: "intent:1",
        status: "completed" as const,
        evidenceStepIds: ["step:1"],
      },
      {
        intentId: "intent:2",
        status: "completed" as const,
        evidenceStepIds: ["step:2"],
      },
      {
        intentId: "intent:3",
        status: "completed" as const,
        evidenceStepIds: [] as string[],
      },
    ],
    messageToUser:
      "car inspection deleted. your dentist appointment is tuesday at 3pm.",
  };
  return { ...f, output };
}
