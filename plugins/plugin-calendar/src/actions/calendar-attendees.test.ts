/**
 * Deterministic coverage for attendee sanitization at the planner-output
 * boundary, before strict calendar-service validation.
 */

import { describe, expect, it } from "vitest";
import { normalizeCalendarAttendees } from "./calendar-handler.ts";

describe("normalizeCalendarAttendees (planner-arg sanitization)", () => {
  it.each([[{ displayName: "Sam" }], [null], [{ email: " " }]])(
    "rejects an entry without an email: %j",
    (...attendees) => {
      expect(() => normalizeCalendarAttendees({ attendees })).toThrow(
        "generated details.attendees arguments are malformed",
      );
    },
  );

  it("keeps a proposal whose email is not an address for the attendee policy to decide", () => {
    expect(
      normalizeCalendarAttendees({
        attendees: [
          { email: "dana", displayName: "Dana", optional: false },
          { email: "sam@acme.co", displayName: "Sam" },
          "marco",
          { email: "11:15:00" },
          { email: "America/Los_Angeles" },
        ],
      }),
    ).toEqual([
      { email: "dana", displayName: "Dana", optional: false },
      { email: "sam@acme.co", displayName: "Sam" },
      { email: "marco" },
      { email: "11:15:00" },
      { email: "America/Los_Angeles" },
    ]);
  });

  it("preserves explicitly supplied addresses without guessing whether a domain was invented", () => {
    const attendees = [
      { email: "sam@example.com", displayName: "Sam" },
      { email: "guest@Example.ORG" },
      { email: "qa@team.test" },
    ];
    expect(normalizeCalendarAttendees({ attendees })).toEqual(attendees);
  });

  it("returns undefined when the details carry no attendees", () => {
    expect(normalizeCalendarAttendees({})).toBeUndefined();
    expect(normalizeCalendarAttendees(undefined)).toBeUndefined();
  });
});
