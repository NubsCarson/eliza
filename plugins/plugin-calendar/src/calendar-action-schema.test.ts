/** Exercises current and historical calendar requests at the actual argument-validation boundary. */

import {
  type Action,
  type ActionParameterSchema,
  validateToolArgs,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  createCalendarActionRunner,
  normalizeCalendarDetails,
} from "./actions/calendar-handler";
import type { CalendarActionDeps } from "./actions/deps";
import {
  CALENDAR_CREATE_DETAILS_PARAMETER_SCHEMA,
  CALENDAR_DELETE_DETAILS_PARAMETER_SCHEMA,
  CALENDAR_DETAILS_PARAMETER_SCHEMA,
  CALENDAR_UPDATE_DETAILS_PARAMETER_SCHEMA,
} from "./calendar-action-schema";

function deps(): CalendarActionDeps {
  return {
    async runTextModel() {
      throw new Error("Unexpected model call");
    },
    async runJsonModel() {
      throw new Error("Unexpected model call");
    },
    async recentConversationTexts() {
      return [];
    },
  };
}
describe("calendar argument compatibility", () => {
  it("preserves both accepted attendee forms through argument validation", () => {
    const action = createCalendarActionRunner(deps());
    const args = {
      subaction: "create_event",
      details: {
        attendees: [
          "ron@example.org",
          { email: "sam@example.org", displayName: "Sam", optional: true },
        ],
      },
    };
    expect(validateToolArgs(action, args)).toMatchObject({
      valid: true,
      errors: [],
      args,
    });
  });

  it("accepts canonical create, update and delete arguments at the validation boundary", () => {
    const action = createCalendarActionRunner(deps());
    const create = {
      subaction: "create_event",
      title: "Dentist",
      details: {
        start: "2026-09-18T15:00:00",
        end: "2026-09-18T16:00:00",
        timeZone: "America/New_York",
        location: "4 Pine St",
        description: "bring the insurance card",
        attendees: ["ron@example.org"],
        recurrence: "RRULE:FREQ=WEEKLY;BYDAY=FR",
        allowPast: false,
      },
    };
    const update = {
      subaction: "update_event",
      query: "piano lesson",
      details: {
        eventId: "event-abc123",
        date: "2026-09-17",
        start: "2026-09-18T18:00:00",
        durationMinutes: 45,
        timeZone: "America/New_York",
        newTitle: "Piano lesson (moved)",
        clearFields: ["location"],
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH"],
        recurrenceScope: "this_and_following",
        notifyAttendees: true,
      },
    };
    const remove = {
      subaction: "delete_event",
      details: {
        oldTitle: "Tailor appointment",
        date: "2026-09-18",
        timeZone: "UTC",
        includeHiddenCalendars: true,
        recurrenceScope: "instance",
      },
    };
    for (const args of [create, update, remove]) {
      const result = validateToolArgs(action, args);
      expect(result.errors, args.subaction).toEqual([]);
      expect(result.valid, args.subaction).toBe(true);
      expect(result.args, args.subaction).toEqual(args);
    }
  });

  it("leaves an invented sourceNote to the create handler's grounding instead of rejecting the call", () => {
    // Planner arguments of step-1791371123058-itbbhh, verbatim: no Notes read
    // ran, and the hash pattern failed the call before the handler could drop
    // the reference, costing a second planner and tool round.
    const args = {
      title: "Dentist cleaning",
      details: {
        start: "2026-10-09T14:00:00",
        durationMinutes: 30,
        allowPast: false,
        sourceNote: { agentId: "remilio", noteId: "", contentHash: "" },
      },
    };
    const child = {
      name: "CALENDAR_CREATE_EVENT",
      description: "Create an event.",
      validate: async () => true,
      handler: async () => undefined,
      parameters: [
        { name: "title", description: "", schema: { type: "string" } },
        {
          name: "details",
          description: "",
          schema: CALENDAR_CREATE_DETAILS_PARAMETER_SCHEMA,
        },
      ],
    } as Action;
    const runner = createCalendarActionRunner(deps());
    for (const [action, call] of [
      [child, args],
      [runner, { subaction: "create_event", ...args }],
    ] as const) {
      expect(validateToolArgs(action, call)).toMatchObject({
        valid: true,
        errors: [],
        args: call,
      });
    }
  });

  it("gives update and delete a locator-sized details schema that still accepts their fields", () => {
    // The complete details object made up most of CALENDAR_DELETE_EVENT's
    // 15,965 characters in step-1791361785273-19ihr5.
    const size = (schema: ActionParameterSchema) =>
      JSON.stringify(schema).length;
    expect(size(CALENDAR_DETAILS_PARAMETER_SCHEMA)).toBeGreaterThan(8_000);
    expect(size(CALENDAR_DELETE_DETAILS_PARAMETER_SCHEMA)).toBeLessThan(1_700);
    expect(size(CALENDAR_UPDATE_DETAILS_PARAMETER_SCHEMA)).toBeLessThan(2_500);
    const child = (name: string, details: ActionParameterSchema) =>
      ({
        name,
        description: "Change an existing event.",
        validate: async () => true,
        handler: async () => undefined,
        parameters: [
          { name: "targetKind", description: "", schema: { type: "string" } },
          { name: "target", description: "", schema: { type: "string" } },
          { name: "details", description: "", schema: details },
        ],
      }) as Action;
    const target = { targetKind: "query", target: "Tailor appointment" };
    const remove = {
      ...target,
      details: {
        date: "2026-09-18",
        timeZone: "UTC",
        recurrenceScope: "instance",
        notifyAttendees: true,
        calendarId: "primary",
        grantId: "eliza-calendar",
        mode: "local",
        side: "owner",
      },
    };
    const window = {
      timeMin: "2026-09-18T00:00:00",
      timeMax: "2026-09-19T00:00:00",
      forceSync: true,
    };
    const update = {
      ...target,
      details: {
        ...remove.details,
        start: "2026-09-18T18:00:00",
        end: "2026-09-18T19:00:00",
        durationMinutes: 45,
        newTitle: "Tailor (moved)",
        location: "4 Pine St",
        clearFields: ["description"],
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TH"],
      },
    };
    for (const [action, args] of [
      [
        child(
          "CALENDAR_DELETE_EVENT",
          CALENDAR_DELETE_DETAILS_PARAMETER_SCHEMA,
        ),
        { ...remove, details: { ...remove.details, ...window } },
      ],
      [
        child(
          "CALENDAR_UPDATE_EVENT",
          CALENDAR_UPDATE_DETAILS_PARAMETER_SCHEMA,
        ),
        update,
      ],
    ] as const) {
      expect(validateToolArgs(action, args), action.name).toMatchObject({
        valid: true,
        errors: [],
        args,
      });
    }
    // Creation-only fields stay on the create schema.
    expect(
      validateToolArgs(
        child(
          "CALENDAR_DELETE_EVENT",
          CALENDAR_DELETE_DETAILS_PARAMETER_SCHEMA,
        ),
        { ...target, details: { attendees: ["ron@example.org"] } },
      ).valid,
    ).toBe(false);
  });

  it("accepts a historical timestamp alias before normalizing its value", () => {
    const action = createCalendarActionRunner(deps());
    const args = {
      subaction: "create_event",
      details: { title: "Dentist", start_time: "2026-09-18T15:00:00" },
    };
    const validated = validateToolArgs(action, args);
    expect(validated).toMatchObject({ valid: true, args });
    expect(normalizeCalendarDetails(args.details)?.startAt).toBe(
      "2026-09-18T15:00:00",
    );
  });
  it("preserves canonical values when an alias is also present", () => {
    expect(
      normalizeCalendarDetails({ startAt: "canonical", start_time: "alias" })
        ?.startAt,
    ).toBe("canonical");
  });
});
