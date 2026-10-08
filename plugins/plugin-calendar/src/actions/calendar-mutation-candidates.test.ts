/**
 * Target selection for calendar update/delete when the planner's `details.date`
 * contradicts the only event carrying the requested title. Pure function under
 * test; no runtime, model, or calendar service.
 */

import type { LifeOpsCalendarEvent } from "@elizaos/contracts";
import { describe, expect, it } from "vitest";
import { resolveCalendarMutationCandidates } from "./calendar-handler.js";

const TZ = "America/Los_Angeles";
const NOW = new Date("2026-09-06T21:15:00.000Z");
function event(
  id: string,
  title: string,
  startAt: string,
): LifeOpsCalendarEvent {
  return {
    id,
    title,
    startAt,
    endAt: startAt,
    isAllDay: false,
    timezone: TZ,
  } as unknown as LifeOpsCalendarEvent;
}
const dentistFriday = event(
  "e1",
  "Dentist appointment",
  "2026-09-11T22:00:00.000Z",
);
const dentistSaturday = event(
  "e2",
  "Dentist appointment",
  "2026-09-12T22:00:00.000Z",
);
const gym = event("e3", "Gym session", "2026-09-11T14:00:00.000Z");
describe("resolveCalendarMutationCandidates with a planner-authored date", () => {
  it("separates dates in the title from the source-day constraint", () => {
    const target = event("qa", "September 22 QA", "2026-09-23T16:00:00Z");
    for (const action of ["update", "delete"] as const) {
      for (const [day, expected] of [
        [23, [target]],
        [24, []],
      ] as const) {
        const query = `September 22 QA on September ${day}, 2026`;
        expect(
          resolveCalendarMutationCandidates({
            action,
            events: [target],
            titleHint: query,
            texts: [query],
            timeZone: TZ,
            now: NOW,
          }),
        ).toEqual(expected);
      }
    }
  });
  it("keeps the only title match when details.date alone contradicts it", () => {
    // The planner sent details.date 2026-09-04 while the appointment was on
    // the 11th.
    const candidates = resolveCalendarMutationCandidates({
      action: "update",
      events: [dentistFriday, gym],
      titleHint: "dentist appointment",
      texts: [
        "move my dentist appointment to friday at 4pm",
        undefined,
        "2026-09-04",
      ],
      plannerAuthoredDate: true,
      nonPlannerDateTexts: ["move my dentist appointment to friday at 4pm"],
      timeZone: TZ,
      now: NOW,
    });
    expect(candidates.map((c) => c.id)).toEqual(["e1"]);
  });
  it("does not let details.date yield to a title match that already started", () => {
    expect(
      resolveCalendarMutationCandidates({
        action: "update",
        events: [dentistFriday, gym],
        titleHint: "dentist appointment",
        texts: ["move my dentist appointment to 4pm", undefined, "2026-09-04"],
        plannerAuthoredDate: true,
        nonPlannerDateTexts: ["move my dentist appointment to 4pm"],
        timeZone: TZ,
        now: new Date("2026-09-12T00:00:00.000Z"),
      }),
    ).toEqual([]);
  });
  it("still honours a day the user stated in their own words", () => {
    const candidates = resolveCalendarMutationCandidates({
      action: "update",
      events: [dentistFriday, gym],
      titleHint: "dentist appointment",
      texts: [
        "move my september 4 dentist appointment to 4pm",
        undefined,
        "2026-09-04",
      ],
      plannerAuthoredDate: true,
      timeZone: TZ,
      now: NOW,
    });
    expect(candidates).toEqual([]);
  });
  it("does not turn an unmatched date into permission to mutate the only unrelated event", () => {
    expect(
      resolveCalendarMutationCandidates({
        action: "delete",
        events: [gym],
        titleHint: undefined,
        texts: ["delete the event", "2026-09-04"],
        plannerAuthoredDate: true,
        nonPlannerDateTexts: ["delete the event"],
        timeZone: TZ,
        now: NOW,
      }),
    ).toEqual([]);
  });
  it("preserves an authoritative date even when its bytes equal the planner field", () => {
    expect(
      resolveCalendarMutationCandidates({
        action: "delete",
        events: [dentistFriday],
        titleHint: "dentist appointment",
        texts: ["2026-09-04", "2026-09-04"],
        plannerAuthoredDate: true,
        nonPlannerDateTexts: ["2026-09-04"],
        timeZone: TZ,
        now: NOW,
      }),
    ).toEqual([]);
  });
  it("does not pick among several title matches on a wrong date", () => {
    const candidates = resolveCalendarMutationCandidates({
      action: "update",
      events: [dentistFriday, dentistSaturday],
      titleHint: "dentist appointment",
      texts: ["move my dentist appointment to 4pm", undefined, "2026-09-04"],
      plannerAuthoredDate: true,
      timeZone: TZ,
      now: NOW,
    });
    expect(candidates).toEqual([]);
  });
  it("uses a correct details.date to choose among several title matches", () => {
    const candidates = resolveCalendarMutationCandidates({
      action: "update",
      events: [dentistFriday, dentistSaturday],
      titleHint: "dentist appointment",
      texts: ["move my dentist appointment to 4pm", undefined, "2026-09-12"],
      plannerAuthoredDate: true,
      timeZone: TZ,
      now: NOW,
    });
    expect(candidates.map((c) => c.id)).toEqual(["e2"]);
  });
});

describe("resolveCalendarMutationCandidates with a typed query target", () => {
  // The planner sent targetKind=query target "chimney sweep Oct 7" (today);
  // the only Chimney sweep was on Friday Oct 9.
  const chimney = event("c1", "Chimney sweep", "2026-10-09T22:00:00.000Z");
  const resolve = (
    action: "update" | "delete",
    events: LifeOpsCalendarEvent[],
    userText: string,
    now = new Date("2026-10-07T17:00:00.000Z"),
  ) =>
    resolveCalendarMutationCandidates({
      action,
      events,
      titleHint: "chimney sweep Oct 7",
      texts: action === "update" ? ["chimney sweep Oct 7"] : [userText],
      plannerAuthoredDate: true,
      nonPlannerDateTexts: [userText],
      timeZone: TZ,
      now,
    });

  it("keeps the only title match when the target's date alone contradicts it", () => {
    expect(
      resolve("update", [chimney, gym], "can you move the chimney thing to 4"),
    ).toEqual([chimney]);
    expect(
      resolve(
        "delete",
        [chimney, gym],
        "go ahead and delete the chimney visit",
      ),
    ).toEqual([chimney]);
  });

  it("does not pick among several title matches on the target's date", () => {
    const later = event("c2", "Chimney sweep", "2026-10-16T22:00:00.000Z");
    expect(
      resolve(
        "update",
        [chimney, later],
        "can you move the chimney thing to 4",
      ),
    ).toEqual([]);
  });

  it("still honours a day the user stated in their own words", () => {
    expect(
      resolve("update", [chimney], "move the october 7 chimney sweep to 4pm"),
    ).toEqual([]);
  });

  it.each([
    ["delete", "delete the chimney thing on the 7th"],
    ["delete", "cancel the chimney sweep scheduled for the 7th"],
    ["delete", "cancel tonight's chimney sweep"],
    ["delete", "cancel the chimney sweep next week"],
    ["update", "move the chimney sweep on the 7th to 4"],
    ["update", "move tonight's chimney sweep to 4"],
  ] as const)(
    "does not yield on a day the date parser cannot read: %s %s",
    (action, text) => {
      expect(resolve(action, [chimney], text)).toEqual([]);
    },
  );

  it("reads a day after an update's destination marker as the destination", () => {
    expect(
      resolve("update", [chimney], "move the chimney sweep to 4 on the 7th"),
    ).toEqual([chimney]);
  });

  it("does not yield to a title match that already started", () => {
    const lastYear = event("c0", "Chimney sweep", "2025-11-09T22:00:00.000Z");
    expect(
      resolve("delete", [lastYear], "go ahead and delete the chimney visit"),
    ).toEqual([]);
  });

  it("counts an all-day event by its civil date, not its UTC-midnight instant", () => {
    const allDay = {
      ...event("c3", "Chimney sweep", "2026-10-08T00:00:00.000Z"),
      endAt: "2026-10-09T00:00:00.000Z",
      isAllDay: true,
    } as LifeOpsCalendarEvent;
    // 20:00 on Oct 7 in Los Angeles is already Oct 8 03:00 UTC.
    const evening = new Date("2026-10-08T03:00:00.000Z");
    expect(
      resolve("delete", [allDay], "delete the chimney visit", evening),
    ).toEqual([allDay]);
  });
});

describe("resolveCalendarMutationCandidates with all-day events", () => {
  // All-day events carry their civil date in the date part of startAt (UTC
  // midnight, as Google and ICS store them); the feed's zone must not shift it.
  const allDay = (id: string, date: string, next: string, timezone: string) =>
    ({
      id,
      title: "Field trip",
      startAt: `${date}T00:00:00.000Z`,
      endAt: `${next}T00:00:00.000Z`,
      isAllDay: true,
      timezone,
    }) as unknown as LifeOpsCalendarEvent;

  it.each(["America/New_York", "Asia/Tokyo"])(
    "targets the all-day event on the stated date in a %s feed",
    (timezone) => {
      const first = allDay("trip-1", "2026-11-01", "2026-11-02", timezone);
      const second = allDay("trip-2", "2026-11-02", "2026-11-03", timezone);
      const query = "delete the field trip on November 1, 2026";

      expect(
        resolveCalendarMutationCandidates({
          action: "delete",
          events: [first, second],
          titleHint: "field trip",
          texts: [query],
          timeZone: timezone,
          now: NOW,
        }),
      ).toEqual([first]);
    },
  );
});
