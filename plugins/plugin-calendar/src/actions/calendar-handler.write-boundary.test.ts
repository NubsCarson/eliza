/** Exercises the actual conversational create boundary, before service writes. */

import type {
  LifeOpsCalendarEvent,
  LifeOpsCalendarSummary,
} from "@elizaos/contracts";
import type { ActionResult, IAgentRuntime, Memory } from "@elizaos/core";
import { ElizaError } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { createCalendarActionRunner } from "./calendar-handler.js";
import {
  evaluateCalendarWriteAvailability,
  findCalendarFreeSlots,
} from "./conflict-detect.js";
import type { CalendarActionDeps, CalendarModelCallArgs } from "./deps.js";

const start = "2027-09-18T20:00:00.000Z";
const end = "2027-09-18T20:30:00.000Z";
const key = {
  provider: "eliza",
  side: "owner",
  grantId: "eliza-calendar",
  connectorAccountId: "eliza-calendar",
  calendarId: "primary",
};
const busy = {
  ...key,
  id: "busy",
  externalId: "busy",
  agentId: "agent",
  title: "Existing appointment",
  startAt: start,
  endAt: end,
  timezone: "America/New_York",
  isAllDay: false,
  attendees: [],
  metadata: {},
  status: "confirmed",
  description: "",
  location: "",
} as LifeOpsCalendarEvent;
function fixture(
  events: LifeOpsCalendarEvent[] = [],
  status = "fresh",
  sourceKey = key,
  calendars?: LifeOpsCalendarSummary[],
) {
  const service = {
    listCalendars: vi.fn(
      async () =>
        calendars ?? [
          {
            ...sourceKey,
            accountEmail: null,
            summary: "Primary",
            description: null,
            primary: true,
            accessRole: "owner",
            backgroundColor: null,
            foregroundColor: null,
            timeZone: "America/New_York",
            selected: true,
            includeInFeed: true,
            selectionVersion: 1,
          },
        ],
    ),
    getCalendarFeed: vi.fn(
      async (_url: string, _options: Record<string, unknown>) => ({
        events,
        state: status === "fresh" ? "complete" : "partial",
        source: "synced",
        syncedAt: new Date().toISOString(),
        sources: [
          { key: sourceKey, status, visibility: "details", error: null },
        ],
      }),
    ),
    prepareCalendarEventCreate: vi.fn(async (_url, request) => ({
      ...request,
      startAt: request.startAt,
      endAt: request.endAt ?? end,
      timeZone: "America/New_York",
      grantId: request.grantId ?? "eliza-calendar",
      calendarId: request.calendarId ?? "primary",
      side: "owner",
    })),
    createCalendarEvent: vi.fn(async (_url, request) => ({
      ...busy,
      ...request,
      description: request.description ?? "",
      location: request.location ?? "",
      id: "created",
      externalId: "created",
      metadata: { version: 1, etag: '"1"' },
    })),
  };
  const reportError = vi.fn();
  const logger = { warn: vi.fn() };
  const runtime = {
    reportError,
    logger,
    agentId: "00000000-0000-4000-8000-000000000aaa",
    getService: (name: string) => (name === "calendar" ? service : null),
    getSetting: () => undefined,
    character: { name: "Eliza" },
  } as unknown as IAgentRuntime;
  return { service, runtime, reportError, logger };
}
async function create(
  extracted: Record<string, unknown>,
  events: LifeOpsCalendarEvent[] = [],
  request?: {
    text: string;
    createdAt: number;
    details?: Record<string, unknown>;
    previousResults?: ActionResult[];
    prepareRejection?: Error;
  },
  sourceKey = key,
  calendars?: LifeOpsCalendarSummary[],
) {
  const { runtime, service, reportError, logger } = fixture(
    events,
    "fresh",
    sourceKey,
    calendars,
  );
  if (request?.prepareRejection) {
    service.prepareCalendarEventCreate.mockRejectedValueOnce(
      request.prepareRejection,
    );
  }
  const parsed = {
    grantId: key.grantId,
    calendarId: key.calendarId,
    ...extracted,
  };
  const runJsonModel = vi.fn(async (_args: CalendarModelCallArgs) => ({
    rawResponse: JSON.stringify(parsed),
    parsed,
  }));
  const schedule = vi.fn(async () => ({
    requestId: "calendar-approval",
    action: "schedule_event" as const,
    state: "pending" as const,
    acceptedAt: "2027-09-17T12:00:00.000Z",
    idempotencyKey: "calendar-approval:test",
    replayed: false,
    text: "Approval required",
  }));
  const action = createCalendarActionRunner({
    mutationGateway: { schedule, modify: vi.fn(), cancel: vi.fn() },
    runJsonModel: runJsonModel as CalendarActionDeps["runJsonModel"],
    runTextModel: async () => null,
    recentConversationTexts: async () => [],
  });
  const message = {
    id: "00000000-0000-4000-8000-000000000aab",
    entityId: "00000000-0000-4000-8000-000000000aac",
    roomId: "00000000-0000-4000-8000-000000000aad",
    createdAt: request?.createdAt ?? Date.now(),
    content: {
      text: request?.text ?? "make a calendar reminder to call dad",
      metadata: { uiTimeZone: "America/New_York" },
    },
  } as Memory;
  const result = await action.handler(runtime, message, undefined, {
    parameters: {
      subaction: "create_event",
      title: "Call dad",
      details: { start, end, ...request?.details },
    },
    ...(request?.previousResults
      ? { actionContext: { previousResults: request.previousResults } }
      : {}),
  });
  return { result, service, runJsonModel, schedule, reportError, logger };
}

describe("calendar conversational write boundary", () => {
  it.each(["create_event", "update_event"] as const)(
    "omits only an exactly equal resolved routing hint from %s extraction",
    async (operation) => {
      const observedAt = "2027-09-17T12:00:00.000Z";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(observedAt));
      try {
        const currentMessage = "Schedule the planning appointment tomorrow.";
        const history =
          "[2027-09-17T11:58:00Z] user: Use the work calendar.\nKeep this continuation line.\n[2027-09-17T11:59:00Z] assistant: What time?";
        const calls: CalendarModelCallArgs[] = [];
        const hints = [
          currentMessage,
          "Resolve the planning appointment time.",
          currentMessage.replace("the planning", "the  planning"),
          currentMessage.toLowerCase(),
        ];
        for (const intent of hints) {
          const { runtime, service } = fixture([busy]);
          const updateCalendarEvent = vi.fn();
          Object.assign(service, {
            getConditionalCalendarMutationTarget: vi.fn(async () => busy),
            updateCalendarEvent,
          });
          const runJsonModel = vi.fn(async (args: CalendarModelCallArgs) => {
            calls.push(args);
            return {
              rawResponse: '{"requiresInput":true}',
              parsed: { requiresInput: true },
            };
          });
          const action = createCalendarActionRunner({
            runJsonModel: runJsonModel as CalendarActionDeps["runJsonModel"],
            runTextModel: async () => null,
            recentConversationTexts: async () => [],
          });
          await action.handler(
            runtime,
            {
              id: "00000000-0000-4000-8000-000000000aab",
              entityId: "00000000-0000-4000-8000-000000000aac",
              roomId: "00000000-0000-4000-8000-000000000aad",
              createdAt: Date.parse(observedAt),
              content: {
                text: currentMessage,
                metadata: { uiTimeZone: "America/New_York" },
              },
            } as Memory,
            { values: { recentMessages: history }, data: {}, text: "" },
            {
              parameters: {
                subaction: operation,
                intent,
                ...(operation === "update_event"
                  ? { targetKind: "eventId", target: busy.externalId }
                  : {}),
                details: {
                  timeZone: "America/New_York",
                  ...(operation === "update_event"
                    ? { eventId: busy.externalId }
                    : { grantId: key.grantId, calendarId: key.calendarId }),
                },
              },
            },
          );
          expect(runJsonModel).toHaveBeenCalledTimes(1);
          expect(service.createCalendarEvent).not.toHaveBeenCalled();
          expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
          expect(updateCalendarEvent).not.toHaveBeenCalled();
        }

        const heading =
          operation === "create_event"
            ? "Routing hint (not authority for scheduling details):"
            : "Routing hint:";
        const equal = calls[0];
        expect(equal.prompt).not.toContain(heading);
        expect(equal.prompt).toContain(history);
        expect(equal.prompt).toContain(observedAt);
        expect(equal.prompt).toContain("Current timezone: America/New_York");
        expect(equal.prompt).toContain(`\n${currentMessage}`);
        expect(equal).toMatchObject({
          actionType: `lifeops.calendar.extract_${operation}`,
          temperature: 0,
          source: "action:calendar",
          responseSchema: { type: "object" },
        });
        if (operation === "create_event") {
          expect(equal.prompt).toContain("LOCAL DATE ANCHORS");
          expect(equal.prompt).toContain('"grantId":"eliza-calendar"');
          expect(equal.prompt).toContain('"calendarId":"primary"');
        } else {
          expect(equal.prompt).toContain("Current event:");
          expect(equal.prompt).toContain(`title: ${busy.title}`);
          expect(equal.prompt).toContain(`startAt: ${busy.startAt}`);
          expect(equal.prompt).toContain(`endAt: ${busy.endAt}`);
        }
        for (const [index, distinct] of calls.entries()) {
          if (index === 0) continue;
          const hintEntry = `${heading}\n${hints[index]}\n`;
          expect(distinct.prompt).toContain(hintEntry);
          expect(distinct.prompt.replace(hintEntry, "")).toBe(equal.prompt);
          expect(distinct.responseSchema).toEqual(equal.responseSchema);
          expect(distinct.actionType).toBe(equal.actionType);
          expect(distinct.temperature).toBe(equal.temperature);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("grounds same-named calendars in their distinct account identities", async () => {
    const calendars = ["personal@example.test", "work@company.test"].map(
      (accountEmail, index) => ({
        provider: "google" as const,
        side: "owner" as const,
        grantId: `connector-account:opaque-${index}`,
        connectorAccountId: `opaque-${index}`,
        calendarId: "primary",
        accountEmail,
        summary: "Primary",
        description: null,
        primary: true,
        accessRole: "owner",
        backgroundColor: null,
        foregroundColor: null,
        timeZone: "UTC",
        selected: true,
        includeInFeed: true,
        selectionVersion: 1,
      }),
    );
    const { service, runJsonModel } = await create(
      { requiresInput: true, grantId: null, calendarId: null },
      [],
      undefined,
      key,
      calendars,
    );
    expect(service.listCalendars).toHaveBeenCalledOnce();
    const prompt = runJsonModel.mock.calls[0]?.[0].prompt;
    expect(prompt).toContain(
      `Authorized calendar account identities: ${JSON.stringify(calendars)}`,
    );
    expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
  });

  it("does not hide calendar sources behind a planner-proposed destination", async () => {
    const { service, result } = await create(
      { requiresInput: true, grantId: null, calendarId: null },
      [],
      {
        text: "Create an event on Google Calendar tomorrow at 3pm.",
        createdAt: Date.parse("2027-09-17T12:00:00Z"),
        details: {
          grantId: "connector-account:guessed",
          calendarId: "guessed",
          mode: "remote",
          side: "agent",
        },
      },
    );
    const options = service.getCalendarFeed.mock.calls[0]?.[1];
    expect(options).toBeDefined();
    expect(options).not.toHaveProperty("grantId");
    expect(options).not.toHaveProperty("calendarId");
    expect(options).not.toHaveProperty("mode");
    expect(options).not.toHaveProperty("side");
    expect(result).toMatchObject({
      success: false,
      data: { requiresInput: true },
    });
    expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
    expect(service.createCalendarEvent).not.toHaveBeenCalled();
  });

  it("prepares the extracted connected account when planner arguments omit its grant", async () => {
    const sourceKey = {
      ...key,
      provider: "google",
      grantId: "connector-account:work",
      connectorAccountId: "work",
    };
    const { result, service, schedule, reportError } = await create(
      {
        title: "Call dad",
        startAt: start,
        endAt: end,
        grantId: sourceKey.grantId,
        calendarId: sourceKey.calendarId,
      },
      [],
      {
        text: "Use my work Google account, primary calendar, on September 18, 2027 at the requested time.",
        createdAt: Date.parse("2027-09-17T12:00:00Z"),
      },
      sourceKey,
    );
    expect(service.prepareCalendarEventCreate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        grantId: sourceKey.grantId,
        calendarId: "primary",
        side: "owner",
      }),
    );
    expect(service.createCalendarEvent).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: { approvalRequired: true },
    });
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          grantId: sourceKey.grantId,
          calendarId: "primary",
        }),
      }),
    );
    expect(reportError).not.toHaveBeenCalled();
  });

  it.each([
    { grantId: null, calendarId: null },
    { grantId: "unavailable-account", calendarId: "primary" },
    { grantId: "eliza-calendar", calendarId: "unknown-calendar" },
  ])(
    "does not write when extracted destination is unresolved: %j",
    async (destination) => {
      const { result, service } = await create({
        title: "Call dad",
        startAt: start,
        endAt: end,
        requiresInput: false,
        ...destination,
      });
      expect(result).toMatchObject({
        success: false,
        data: { requiresInput: true },
      });
      expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
      expect(service.createCalendarEvent).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["2027-03-14T02:30:00", "CALENDAR_LOCAL_TIME_NONEXISTENT"],
    ["2027-11-07T01:30:00", "CALENDAR_LOCAL_TIME_AMBIGUOUS"],
  ])(
    "requests clarification before preparing a write at %s",
    async (startAt, code) => {
      const { result, service } = await create(
        {
          title: "Call dad",
          startAt,
          timeZone: "America/New_York",
          durationMinutes: 30,
        },
        [],
        {
          text: "Schedule Call dad at the requested local time in New York.",
          createdAt: Date.parse("2027-03-01T12:00:00Z"),
        },
      );
      expect(result).toMatchObject({
        success: false,
        effectReceipts: [
          {
            outcome: "failed",
            failure: { code, retryable: false, acceptance: "rejected" },
          },
        ],
        data: {
          error: code,
          requiresInput: true,
          awaitingUserInput: true,
          retryable: false,
          timeClarification: { timeZone: "America/New_York" },
        },
      });
      expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
      expect(service.createCalendarEvent).not.toHaveBeenCalled();
    },
  );

  it("keeps the extracted schedule when an event title contains another date", async () => {
    const { result, service } = await create(
      { title: "September 22 QA", startAt: start, endAt: end },
      [],
      {
        text: 'Create an event called "September 22 QA" tomorrow at 4 PM for 30 minutes.',
        createdAt: Date.parse("2027-09-17T16:00:00Z"),
      },
    );
    expect(result).toMatchObject({ success: true });
    expect(service.createCalendarEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ startAt: start, endAt: end }),
    );
    expect(service.getCalendarFeed).toHaveBeenLastCalledWith(expect.any(URL), {
      side: "owner",
      timeMin: start,
      timeMax: end,
    });
  });
  it("still pauses when the extracted start has already passed", async () => {
    const { result, service } = await create(
      { title: "Call dad", startAt: start, endAt: end },
      [],
      {
        text: "Call dad at 4 PM for 30 minutes.",
        createdAt: Date.parse("2027-09-18T22:00:00Z"),
      },
    );
    expect(result).toMatchObject({
      success: false,
      data: { requiresInput: true, missing: ["confirmed date"] },
    });
    expect(service.createCalendarEvent).not.toHaveBeenCalled();
  });
  it("asks for missing timing despite complete fabricated native arguments", async () => {
    const { result, service, runJsonModel } = await create({
      title: "Call dad",
    });
    expect(runJsonModel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ temperature: 0 }),
    );
    expect(result).toMatchObject({
      success: false,
      data: {
        requiresInput: true,
        awaitingUserInput: true,
        missing: ["startAt"],
      },
    });
    expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
    expect(service.createCalendarEvent).not.toHaveBeenCalled();
  });
  it("blocks a grounded proposed time that overlaps an existing event", async () => {
    const { result, service } = await create(
      { title: "Call dad", startAt: start, endAt: end },
      [busy],
    );
    expect(result).toMatchObject({
      success: false,
      data: {
        requiresInput: true,
        awaitingUserInput: true,
        availability: {
          definitive: true,
          conflicts: [{ eventB: { id: "busy" } }],
          alternatives: [
            {
              start: "2027-09-18T20:30:00.000Z",
              end: "2027-09-18T21:00:00.000Z",
            },
            {
              start: "2027-09-18T21:00:00.000Z",
              end: "2027-09-18T21:30:00.000Z",
            },
          ],
        },
      },
    });
    expect(service.createCalendarEvent).not.toHaveBeenCalled();
  });
  it("writes a grounded free time after checking the exact proposal range", async () => {
    const { result, service } = await create({
      title: "Call dad",
      startAt: start,
      endAt: end,
    });
    expect(result).toMatchObject({ success: true });
    expect(service.createCalendarEvent).toHaveBeenCalledOnce();
    expect(service.getCalendarFeed).toHaveBeenLastCalledWith(expect.any(URL), {
      side: "owner",
      timeMin: start,
      timeMax: end,
    });
  });
  describe("planner-supplied note provenance", () => {
    const requestedAt = Date.parse("2027-09-17T12:00:00Z");
    const readSource = {
      agentId: "00000000-0000-4000-8000-000000000aaa",
      noteId: "note-6f1c2f9e-2b9a-4c1e-9a55-0d7f4f0b5e11",
      contentHash: "5d41402abc4b2a76b9719d911017c592".repeat(2),
    };
    // Live 2026-10-07 (step-1791343285077-ubsddk) planner arguments verbatim.
    const inventedSource = {
      agentId: "remilio-nubilio",
      noteId: "piano_tuner_visit_friday_3pm",
      contentHash: "0".repeat(64),
    };
    const notesRead = (sourceNote: typeof readSource): ActionResult => ({
      success: true,
      data: {
        actionName: "NOTES_GET",
        op: "get",
        notes: [
          { id: sourceNote.noteId, title: "Call dad", body: "", sourceNote },
        ],
      },
    });

    it.each([
      inventedSource,
      // step-1791371123058-itbbhh, verbatim: empty ID and hash, which the
      // planner schema no longer rejects before this grounding check.
      { agentId: "remilio", noteId: "", contentHash: "" },
    ])(
      "creates without a user-input pause when no Notes read grounds an invented sourceNote %o",
      async (sourceNote) => {
        const { result, service, logger, reportError } = await create(
          { title: "Call dad", startAt: start, endAt: end },
          [],
          {
            text: "put call dad on my calendar",
            createdAt: requestedAt,
            details: { sourceNote },
          },
        );
        expect(result).toMatchObject({
          success: true,
          effectReceipts: [{ outcome: "applied" }],
        });
        expect(result.data?.awaitingUserInput).toBeUndefined();
        expect(result.data?.requiresInput).toBeUndefined();
        expect(service.prepareCalendarEventCreate).toHaveBeenCalledOnce();
        expect(
          service.prepareCalendarEventCreate.mock.calls[0]?.[1].sourceNote,
        ).toBeUndefined();
        expect(service.createCalendarEvent).toHaveBeenCalledOnce();
        expect(
          service.createCalendarEvent.mock.calls[0]?.[1].sourceNote,
        ).toBeUndefined();
        expect(logger.warn).toHaveBeenCalledOnce();
        expect(reportError).not.toHaveBeenCalled();
      },
    );

    it("passes an exact reference from this turn's Notes read to the service", async () => {
      const { result, service, logger } = await create(
        { title: "Call dad", startAt: start, endAt: end },
        [],
        {
          text: "put my call dad note on the calendar",
          createdAt: requestedAt,
          details: { sourceNote: readSource },
          previousResults: [notesRead(readSource)],
        },
      );
      expect(result).toMatchObject({ success: true });
      expect(service.prepareCalendarEventCreate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceNote: readSource }),
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("returns a planner-repairable rejection for a reference the Notes read did not return", async () => {
      const { result, service, runJsonModel, reportError } = await create(
        { title: "Call dad", startAt: start, endAt: end },
        [],
        {
          text: "put my call dad note on the calendar",
          createdAt: requestedAt,
          details: {
            sourceNote: { ...readSource, contentHash: "0".repeat(64) },
          },
          previousResults: [notesRead(readSource)],
        },
      );
      expect(result).toMatchObject({
        success: false,
        effectReceipts: [
          {
            outcome: "failed",
            failure: {
              code: "CALENDAR_NOTE_SOURCE_UNGROUNDED",
              acceptance: "rejected",
              retryable: false,
            },
          },
        ],
        data: {
          error: "CALENDAR_NOTE_SOURCE_UNGROUNDED",
          coachingFailure: true,
          invalidParameterNames: ["details.sourceNote"],
        },
      });
      expect(result.data?.awaitingUserInput).toBeUndefined();
      expect(result.data?.requiresInput).toBeUndefined();
      expect(runJsonModel).not.toHaveBeenCalled();
      expect(service.getCalendarFeed).not.toHaveBeenCalled();
      expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
      expect(reportError).toHaveBeenCalledWith(
        "calendar:action",
        expect.anything(),
        expect.objectContaining({
          diagnosticOnly: true,
          code: "CALENDAR_NOTE_SOURCE_UNGROUNDED",
        }),
      );
    });

    it("lets the service verify a note the user named and still pauses on its conflict", async () => {
      const { result, service, logger } = await create(
        { title: "Call dad", startAt: start, endAt: end },
        [],
        {
          text: `Schedule Call dad from note ${readSource.noteId}.`,
          createdAt: requestedAt,
          details: { sourceNote: readSource },
          prepareRejection: new ElizaError(
            "The source note changed or is unavailable. Read it again and reconcile the calendar draft before creating the event.",
            { code: "CALENDAR_NOTE_SOURCE_CONFLICT", severity: "ephemeral" },
          ),
        },
      );
      expect(service.prepareCalendarEventCreate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ sourceNote: readSource }),
      );
      expect(result).toMatchObject({
        success: false,
        data: {
          error: "CALENDAR_NOTE_SOURCE_CONFLICT",
          requiresInput: true,
          awaitingUserInput: true,
        },
      });
      expect(service.createCalendarEvent).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
  describe("planner-supplied attendees", () => {
    // Live 2026-10-07 battery P9a (step-1791354566188-3bjhdw) and P9c1
    // (step-1791354593007-8y495g): planner arguments and extraction verbatim.
    const p9aSourceNote = {
      agentId: "main",
      noteId: "019f3284-5f6a-7904-ab98-92c0992a9162",
      contentHash:
        "477dcbf2a8551a5eb5bf801662a9f66e49bc34190829e658fc3e33818fbb684c",
    };
    async function live(args: {
      observedAt: string;
      text: string;
      parameters: Record<string, unknown>;
      extracted: Record<string, unknown>;
      previousResults?: ActionResult[];
    }) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(args.observedAt));
      try {
        const { runtime, service, reportError, logger } = fixture();
        const action = createCalendarActionRunner({
          mutationGateway: {
            schedule: vi.fn(),
            modify: vi.fn(),
            cancel: vi.fn(),
          },
          runJsonModel: (async () => ({
            rawResponse: JSON.stringify(args.extracted),
            parsed: args.extracted,
          })) as CalendarActionDeps["runJsonModel"],
          runTextModel: async () => null,
          recentConversationTexts: async () => [],
        });
        const result = await action.handler(
          runtime,
          {
            id: "00000000-0000-4000-8000-000000000aab",
            entityId: "00000000-0000-4000-8000-000000000aac",
            roomId: "00000000-0000-4000-8000-000000000aad",
            createdAt: Date.parse(args.observedAt),
            content: {
              text: args.text,
              metadata: { uiTimeZone: "America/New_York" },
            },
          } as Memory,
          undefined,
          {
            parameters: args.parameters,
            ...(args.previousResults
              ? { actionContext: { previousResults: args.previousResults } }
              : {}),
          },
        );
        return { result, service, reportError, logger };
      } finally {
        vi.useRealTimers();
      }
    }
    const p9a = (previousResults?: ActionResult[]) =>
      live({
        observedAt: "2026-10-07T06:29:26.150Z",
        text: "put a car inspection on my calendar friday at 3pm",
        parameters: {
          action: "create_event",
          title: "car inspection",
          details: {
            start: "2026-10-09T15:00:00",
            durationMinutes: 60,
            sourceNote: p9aSourceNote,
            attendees: [{ email: "sam@nubilio.org", displayName: "Sam" }],
          },
        },
        extracted: {
          requiresInput: false,
          clarification: null,
          grantId: "eliza-calendar",
          calendarId: "primary",
          title: "car inspection",
          description: null,
          location: null,
          startAt: "2026-10-09T15:00:00",
          endAt: null,
          timeZone: "America/New_York",
          recurrence: null,
          travelOriginAddress: null,
          durationMinutes: 60,
          isShortPreparation: false,
        },
        previousResults,
      });

    it("creates P9a without the invented note or the unrequested guest", async () => {
      const { result, service, logger, reportError } = await p9a();
      expect(result).toMatchObject({
        success: true,
        effectReceipts: [{ outcome: "applied" }],
        data: {
          attendeesNotAdded: [
            {
              email: "sam@nubilio.org",
              displayName: "Sam",
              reason: "not_requested",
            },
          ],
        },
      });
      expect(result.data?.awaitingUserInput).toBeUndefined();
      const written = service.createCalendarEvent.mock.calls[0]?.[1];
      expect(written).toMatchObject({
        grantId: "eliza-calendar",
        title: "car inspection",
      });
      expect(written?.attendees).toBeUndefined();
      expect(written?.sourceNote).toBeUndefined();
      expect(JSON.stringify(result.data?.replyContext)).toContain(
        "Sam <sam@nubilio.org> was not added as a guest: the user did not ask for this guest.",
      );
      // The invented sourceNote is dropped on its own, before the attendee gate.
      expect(logger.warn).toHaveBeenCalledOnce();
      expect(reportError).not.toHaveBeenCalled();
    });

    it("rejects the P9a sourceNote before any attendee or calendar work when Notes returned another", async () => {
      const { result, service } = await p9a([
        {
          success: true,
          data: {
            actionName: "NOTES_GET",
            op: "get",
            notes: [
              {
                id: "other",
                title: "Oil change",
                body: "",
                sourceNote: { ...p9aSourceNote, noteId: "other" },
              },
            ],
          },
        },
      ]);
      expect(result).toMatchObject({
        success: false,
        data: {
          error: "CALENDAR_NOTE_SOURCE_UNGROUNDED",
          invalidParameterNames: ["details.sourceNote"],
        },
      });
      expect(service.getCalendarFeed).not.toHaveBeenCalled();
      expect(service.createCalendarEvent).not.toHaveBeenCalled();
    });

    it("creates P9c1 on the built-in calendar and reports the unverified named guest", async () => {
      const { result, service } = await live({
        observedAt: "2026-10-07T06:29:52.983Z",
        text: "add a 30 min call with marcus thursday at 10am",
        parameters: {
          action: "create_event",
          intent: "add a 30 min call with marcus thursday at 10am",
          title: "Call with Marcus",
          details: {
            start: "2026-10-08T10:00:00",
            durationMinutes: 30,
            attendees: [{ email: "marcus@unknown.com" }],
          },
        },
        extracted: {
          requiresInput: false,
          clarification: null,
          grantId: "eliza-calendar",
          calendarId: "primary",
          title: "call with marcus",
          startAt: "2026-10-08T10:00:00",
          endAt: "2026-10-08T10:30:00",
          timeZone: "America/New_York",
          durationMinutes: 30,
        },
      });
      expect(result).toMatchObject({
        success: true,
        effectReceipts: [{ outcome: "applied" }],
        data: {
          attendeesNotAdded: [
            { email: "marcus@unknown.com", reason: "address_unverified" },
          ],
        },
      });
      const written = service.createCalendarEvent.mock.calls[0]?.[1];
      expect(written).toMatchObject({ title: "call with marcus" });
      expect(written?.attendees).toBeUndefined();
      expect(JSON.stringify(result.data?.replyContext)).toContain(
        "marcus@unknown.com was not added as a guest: the user did not give that address.",
      );
    });

    it("creates on the built-in calendar for a guest given by name only, on the owner's local day", async () => {
      // Sent after midnight UTC while it is still the previous evening for the
      // owner: both model dates count "tomorrow" from the UTC day.
      const { result, service } = await live({
        observedAt: "2026-10-08T03:18:02.508Z",
        text: "put a 20 min call with theo on my calendar tomorrow at 3pm",
        parameters: {
          action: "create_event",
          title: "Call with Theo",
          details: {
            start: "2026-10-09T15:00:00",
            durationMinutes: 20,
            attendees: [{ email: "theo" }],
          },
        },
        extracted: {
          requiresInput: false,
          clarification: null,
          grantId: "eliza-calendar",
          calendarId: "primary",
          title: "Call with Theo",
          startAt: "2026-10-09T15:00:00",
          endAt: "2026-10-09T15:20:00",
          timeZone: "America/New_York",
          durationMinutes: 20,
        },
      });
      expect(result).toMatchObject({
        success: true,
        effectReceipts: [{ outcome: "applied" }],
        data: {
          attendeesNotAdded: [{ email: "theo", reason: "address_unverified" }],
        },
      });
      const written = service.createCalendarEvent.mock.calls[0]?.[1];
      expect(written).toMatchObject({
        title: "Call with Theo",
        startAt: "2026-10-08T19:00:00.000Z",
        endAt: "2026-10-08T19:20:00.000Z",
      });
      expect(written?.attendees).toBeUndefined();
    });

    const google = {
      ...key,
      provider: "google",
      grantId: "connector-account:work",
      connectorAccountId: "work",
    };
    const googleCalendars = [
      {
        ...google,
        provider: "google" as const,
        side: "owner" as const,
        accountEmail: "sam@acme.com",
        summary: "Primary",
        description: null,
        primary: true,
        accessRole: "owner",
        backgroundColor: null,
        foregroundColor: null,
        timeZone: "America/New_York",
        selected: true,
        includeInFeed: true,
        selectionVersion: 1,
      },
    ];
    it("still pauses a shared calendar before inviting a named guest's unverified address", async () => {
      const { result, service, schedule } = await create(
        {
          title: "Call with Marcus",
          startAt: start,
          endAt: end,
          grantId: google.grantId,
        },
        [],
        {
          text: "add a call with marcus on my work google calendar",
          createdAt: Date.parse("2027-09-17T12:00:00Z"),
          details: { attendees: [{ email: "marcus@unknown.com" }] },
        },
        google,
        googleCalendars,
      );
      expect(result).toMatchObject({
        success: false,
        data: {
          error: "CALENDAR_ATTENDEE_IDENTITY_REQUIRED",
          awaitingUserInput: true,
        },
      });
      expect(service.prepareCalendarEventCreate).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    });

    it("never requires the shared calendar's own account as a guest", async () => {
      const { result, schedule } = await create(
        {
          title: "Review",
          startAt: start,
          endAt: end,
          grantId: google.grantId,
        },
        [],
        {
          text: "sam here, put the review on my work google calendar",
          createdAt: Date.parse("2027-09-17T12:00:00Z"),
          details: {
            attendees: [{ email: "sam@acme.com", displayName: "Sam" }],
          },
        },
        google,
        googleCalendars,
      );
      expect(result).toMatchObject({
        success: true,
        data: {
          approvalRequired: true,
          attendeesNotAdded: [
            {
              email: "sam@acme.com",
              displayName: "Sam",
              reason: "calendar_account",
            },
          ],
        },
      });
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          request: expect.not.objectContaining({
            attendees: expect.anything(),
          }),
        }),
      );
    });
  });
  it("excludes only the moved event and never calls stale coverage free", async () => {
    const { runtime, service } = fixture([busy]);
    const result = await evaluateCalendarWriteAvailability({
      runtime,
      startAt: start,
      endAt: end,
      timeZone: "America/New_York",
      excludeEventId: "busy",
    });
    expect(result.definitive).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(service.getCalendarFeed).toHaveBeenCalledOnce();
    const stale = fixture([], "stale");
    expect(
      (
        await evaluateCalendarWriteAvailability({
          runtime: stale.runtime,
          startAt: start,
          endAt: end,
          timeZone: "America/New_York",
        })
      ).definitive,
    ).toBe(false);
  });
  it.each([
    ["2027-09-18", "4:00 PM EDT", "4:30 PM EDT"],
    ["2027-01-18", "3:00 PM EST", "3:30 PM EST"],
  ])(
    "grounds conflict reply times in the requested zone on %s",
    async (day, localStart, localEnd) => {
      const startAt = `${day}T20:00:00.000Z`;
      const endAt = `${day}T20:30:00.000Z`;
      const { runtime } = fixture([{ ...busy, startAt, endAt }]);
      const result = await evaluateCalendarWriteAvailability({
        runtime,
        startAt,
        endAt,
        timeZone: "America/New_York",
      });
      expect(result.localTimes.timeZone).toBe("America/New_York");
      expect(result.localTimes.conflicts).toEqual([
        {
          title: busy.title,
          start: expect.stringContaining(localStart),
          end: expect.stringContaining(localEnd),
        },
      ]);
      expect(result.conflicts[0]?.eventB.startISO).toBe(startAt);
      expect(result.conflicts[0]?.eventB.endISO).toBe(endAt);
      expect(result.localTimes.alternatives[0]?.start).toContain(localEnd);
      expect(result.alternatives?.[0]?.start).toBe(endAt);
    },
  );
});

describe("calendar conversational update boundary", () => {
  async function update(
    extracted: Record<string, unknown>,
    identifyTarget = true,
    plannerFields: Record<string, unknown> = {},
    targetSelector?: { query?: string; eventId?: string },
    request?: {
      text: string;
      createdAt: number;
      details?: Record<string, unknown>;
    },
  ) {
    const { service, runtime } = fixture(
      targetSelector?.query ? [{ ...busy, metadata: { etag: '"1"' } }] : [],
    );
    const target = { ...busy, metadata: { etag: '"1"' } };
    const updateCalendarEvent = vi.fn(async (_url, request) => ({
      ...target,
      ...request,
      // Match the service PATCH contract: omitted fields retain stored values.
      startAt: request.startAt ?? target.startAt,
      endAt: request.endAt ?? target.endAt,
      metadata: { etag: '"2"' },
    }));
    Object.assign(service, {
      getConditionalCalendarMutationTarget: vi.fn(async () => target),
      updateCalendarEvent,
    });
    const action = createCalendarActionRunner({
      runJsonModel: (async () => ({
        rawResponse: JSON.stringify(extracted),
        parsed: extracted,
      })) as CalendarActionDeps["runJsonModel"],
      runTextModel: async () => null,
      recentConversationTexts: async () => [],
    });
    const result = await action.handler(
      runtime,
      {
        id: "00000000-0000-4000-8000-000000000aab",
        entityId: "00000000-0000-4000-8000-000000000aac",
        roomId: "00000000-0000-4000-8000-000000000aad",
        createdAt: request?.createdAt ?? Date.now(),
        content: {
          text:
            request?.text ??
            (identifyTarget
              ? "Move that appointment to 5 PM, keeping its duration."
              : "Use the first one, 9:00 AM."),
          metadata: { uiTimeZone: "America/New_York" },
        },
      } as Memory,
      undefined,
      {
        parameters: {
          subaction: "update_event",
          ...(targetSelector
            ? {
                targetKind: targetSelector.eventId ? "eventId" : "query",
                target: targetSelector.eventId ?? targetSelector.query,
              }
            : {}),
          details: {
            ...(identifyTarget ? { eventId: "busy" } : {}),
            start: "2027-09-18T14:00:00",
            end: "2027-09-18T16:00:00",
            notifyAttendees: true,
            ...plannerFields,
          },
        },
      },
    );
    return { result, service, updateCalendarEvent };
  }
  it("does not rewrite a resolved future Saturday to an already-passed Saturday", async () => {
    const { result, service, updateCalendarEvent } = await update(
      { startAt: "2027-09-25T17:00:00" },
      true,
      {},
      undefined,
      {
        text: "Move that appointment to Saturday at 5 PM.",
        createdAt: Date.parse("2027-09-19T02:15:00Z"),
      },
    );
    expect(result.success).toBe(true);
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1]).toMatchObject({
      startAt: "2027-09-25T17:00:00",
      endAt: "2027-09-25T17:30:00",
    });
    expect(service.getCalendarFeed).toHaveBeenLastCalledWith(expect.any(URL), {
      side: "owner",
      timeMin: "2027-09-25T21:00:00.000Z",
      timeMax: "2027-09-25T21:30:00.000Z",
    });
  });
  it.each([{ eventId: "busy" }, { query: "Existing appointment" }])(
    "resolves a promoted typed target %j",
    async (target) => {
      const { result, updateCalendarEvent } = await update(
        { startAt: "2027-09-18T17:00:00" },
        false,
        {},
        target,
      );
      expect(result.success).toBe(true);
      expect(updateCalendarEvent).toHaveBeenCalledOnce();
      expect(updateCalendarEvent.mock.calls[0][1].eventId).toBe("busy");
    },
  );
  it("marks only the missing-target preflight as coaching without reading or writing", async () => {
    const { result, service, updateCalendarEvent } = await update({}, false);
    expect(result).toMatchObject({
      success: false,
      data: { error: "CALENDAR_TARGET_UNRESOLVED", coachingFailure: true },
      effectReceipts: [{ outcome: "noop" }],
    });
    expect(service.getCalendarFeed).not.toHaveBeenCalled();
    expect(service.getConditionalCalendarMutationTarget).not.toHaveBeenCalled();
    expect(updateCalendarEvent).not.toHaveBeenCalled();
  });
  it("uses the extracted local range instead of mixing it with planner timing", async () => {
    const { service, updateCalendarEvent } = await update({
      startAt: "2027-09-18T17:00:00",
    });
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1]).toMatchObject({
      startAt: "2027-09-18T17:00:00",
      endAt: "2027-09-18T17:30:00",
      title: undefined,
      description: undefined,
      notifyAttendees: false,
    });
    expect(service.getCalendarFeed).toHaveBeenLastCalledWith(expect.any(URL), {
      side: "owner",
      timeMin: "2027-09-18T21:00:00.000Z",
      timeMax: "2027-09-18T21:30:00.000Z",
    });
  });
  it("does not save planner-authored unrelated fields during a time change", async () => {
    const { updateCalendarEvent } = await update(
      { startAt: "2027-09-18T17:00:00" },
      true,
      {
        newTitle: "Invented",
        description: "Invented",
        location: "primary",
        clearFields: ["location"],
      },
    );
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1]).toMatchObject({
      title: undefined,
      description: undefined,
      location: undefined,
    });
  });
  it.each([{}, { requiresInput: false, startAt: null, endAt: null }])(
    "does not revive planner timing after empty extraction: %j",
    async (extracted) => {
      const { result, updateCalendarEvent } = await update(extracted);
      expect(result).toMatchObject({
        success: false,
        data: { requiresInput: true },
      });
      expect(updateCalendarEvent).not.toHaveBeenCalled();
    },
  );
  it("does not save a planner-invented sourceNote or attendee on a move", async () => {
    // Live 2026-10-07 (step-1791343326959-qtmzpg) planner arguments verbatim.
    const { result, updateCalendarEvent } = await update(
      { startAt: "2027-09-18T17:00:00" },
      true,
      {
        sourceNote: {
          agentId: "message-handler:1791343327488",
          noteId: "message-handler:1791343327488",
          contentHash: "8b66480b".padEnd(64, "0"),
        },
        attendees: [{ email: "sam@theagent.ai" }],
      },
    );
    expect(result.success).toBe(true);
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1].sourceNote).toBeUndefined();
    expect(updateCalendarEvent.mock.calls[0][1].attendees).toBeUndefined();
  });
  it("does not attach planner timing or timezone to an extracted rename", async () => {
    const { updateCalendarEvent } = await update(
      { title: "Renamed appointment" },
      true,
      { timeZone: "UTC" },
    );
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1]).toMatchObject({
      title: "Renamed appointment",
      startAt: undefined,
      endAt: undefined,
      timeZone: "America/New_York",
    });
  });
  it("preserves extracted replacements and explicit clearing", async () => {
    const { updateCalendarEvent } = await update({
      title: "Requested title",
      description: "Requested description",
      clearFields: ["location"],
    });
    expect(updateCalendarEvent).toHaveBeenCalledOnce();
    expect(updateCalendarEvent.mock.calls[0][1]).toMatchObject({
      title: "Requested title",
      description: "Requested description",
      location: "",
    });
  });
  it.each([{ requiresInput: true, clarification: "What exact time?" }])(
    "pauses an unresolved update without borrowing planner timestamps",
    async (extracted) => {
      const { result, updateCalendarEvent } = await update(extracted);
      expect(result).toMatchObject({
        success: false,
        data: { requiresInput: true },
      });
      expect(result.data?.coachingFailure).not.toBe(true);
      expect(updateCalendarEvent).not.toHaveBeenCalled();
    },
  );
});

describe("verified alternative slots", () => {
  const range = { start: "2027-09-18T20:00:00Z", end: "2027-09-18T22:00:00Z" };
  const source = {
    id: "owner",
    status: "fresh" as const,
    visibility: "details" as const,
    events: [
      {
        id: "busy",
        title: "Busy",
        startISO: "2027-09-18T20:00:00Z",
        endISO: "2027-09-18T20:30:00Z",
      },
    ],
  };
  it("fits the full duration after blockers without overlapping its own suggestions", () => {
    expect(
      findCalendarFreeSlots({
        range,
        timeZone: "America/New_York",
        sources: [source],
        durationMs: 45 * 60_000,
      }),
    ).toEqual([
      { start: "2027-09-18T20:30:00.000Z", end: "2027-09-18T21:15:00.000Z" },
      { start: "2027-09-18T21:15:00.000Z", end: "2027-09-18T22:00:00.000Z" },
    ]);
  });
  it("does not offer free times from stale or unavailable coverage", () => {
    for (const status of ["stale", "error", "disconnected"] as const) {
      expect(
        findCalendarFreeSlots({
          range,
          timeZone: "UTC",
          sources: [{ ...source, status }],
          durationMs: 15 * 60_000,
        }),
      ).toEqual([]);
    }
  });
  it("does not squeeze an event beyond the window", () => {
    expect(
      findCalendarFreeSlots({
        range,
        timeZone: "UTC",
        sources: [source],
        durationMs: 100 * 60_000,
      }),
    ).toEqual([]);
  });
});
