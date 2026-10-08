/**
 * Planner-supplied addresses are written only with explicit user address
 * evidence. Without it the built-in calendar creates without them and reports
 * the omission; a shared calendar pauses only for a guest the user named.
 * Pure helper, no runtime; the real-PGlite handler case lives in
 * test/eliza-calendar.pglite.test.ts.
 */
import { describe, expect, it } from "vitest";
import { userAuthorizedCalendarAttendees } from "./calendar-handler";

const builtIn = { sharesWithGuests: false };
const shared = { sharesWithGuests: true };

describe("userAuthorizedCalendarAttendees", () => {
  it("keeps addresses the user wrote", () => {
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "bob@acme.com" }],
        ["invite bob@acme.com to the standup at 10"],
        shared,
      ),
    ).toEqual({ attendees: [{ email: "bob@acme.com" }], notAdded: [] });
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "bob@acme.com" }],
        ["book it for friday at 2", "bob@acme.com should be on it"],
        shared,
      ).attendees,
    ).toEqual([{ email: "bob@acme.com" }]);
  });

  it("creates on the built-in calendar without an invented guest and says why", () => {
    // Live 2026-10-07 P9a and P9c1 planner attendees, verbatim.
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "sam@nubilio.org", displayName: "Sam" }],
        ["put a car inspection on my calendar friday at 3pm"],
        builtIn,
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [
        {
          email: "sam@nubilio.org",
          displayName: "Sam",
          reason: "not_requested",
        },
      ],
    });
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "marcus@unknown.com" }],
        ["add a 30 min call with marcus thursday at 10am"],
        builtIn,
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [{ email: "marcus@unknown.com", reason: "address_unverified" }],
    });
  });

  it("keeps a written guest while leaving an unverified one off", () => {
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "bob@acme.com" }, { email: "eve@acme.com" }],
        ["set up a call with bob@acme.com and eve tomorrow at 9"],
        builtIn,
      ),
    ).toEqual({
      attendees: [{ email: "bob@acme.com" }],
      notAdded: [{ email: "eve@acme.com", reason: "address_unverified" }],
    });
  });

  it("pauses a shared calendar only for a named guest without an address", () => {
    expect(() =>
      userAuthorizedCalendarAttendees(
        [{ email: "dana.k@acme.com", displayName: "Dana K" }],
        ["lunch with dana k on friday at noon"],
        shared,
      ),
    ).toThrow("gave no email address");
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "dana@acme.com", displayName: "Dana" }],
        ["add a dentist appointment friday at 3pm"],
        shared,
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [
        {
          email: "dana@acme.com",
          displayName: "Dana",
          reason: "not_requested",
        },
      ],
    });
  });

  it("treats a bare name in the email field as a named guest without an address", () => {
    const attendees = [{ email: "theo" }];
    const userTexts = [
      "put a 20 min call with theo on my calendar tomorrow at 3pm",
    ];
    expect(
      userAuthorizedCalendarAttendees(attendees, userTexts, builtIn),
    ).toEqual({
      attendees: undefined,
      notAdded: [{ email: "theo", reason: "address_unverified" }],
    });
    expect(() =>
      userAuthorizedCalendarAttendees(attendees, userTexts, shared),
    ).toThrow("gave no email address");
  });

  it("never keeps an entry that is not an address", () => {
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "bob@acme" }],
        ["invite bob@acme to the standup at 10"],
        builtIn,
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [{ email: "bob@acme", reason: "address_unverified" }],
    });
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "11:15:00" }, { email: "America/Los_Angeles" }],
        ["latency comparison september 18 at 3 pm new york time"],
        shared,
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [
        { email: "11:15:00", reason: "not_requested" },
        { email: "America/Los_Angeles", reason: "not_requested" },
      ],
    });
  });

  it("never requires the calendar's own account as a guest", () => {
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "Sam@Acme.com", displayName: "Sam" }],
        ["sam here: book the review friday at 3pm"],
        { sharesWithGuests: true, accountEmails: ["sam@acme.com", null] },
      ),
    ).toEqual({
      attendees: undefined,
      notAdded: [
        {
          email: "Sam@Acme.com",
          displayName: "Sam",
          reason: "calendar_account",
        },
      ],
    });
  });

  it("never keeps a reserved example-domain address, even when quoted", () => {
    expect(() =>
      userAuthorizedCalendarAttendees(
        [{ email: "someone@example.com" }],
        ["invite someone@example.com"],
        shared,
      ),
    ).toThrow("gave no email address");
    expect(
      userAuthorizedCalendarAttendees(
        [{ email: "someone@example.com" }],
        ["invite someone@example.com"],
        builtIn,
      ).notAdded,
    ).toEqual([{ email: "someone@example.com", reason: "address_unverified" }]);
  });

  it("treats an unknown destination as shared", () => {
    expect(() =>
      userAuthorizedCalendarAttendees(
        [{ email: "marcus@unknown.com" }],
        ["add a 30 min call with marcus thursday at 10am"],
      ),
    ).toThrow("gave no email address");
  });

  it("passes undefined through and drops an empty list", () => {
    expect(userAuthorizedCalendarAttendees(undefined, ["x"])).toEqual({
      attendees: undefined,
      notAdded: [],
    });
    expect(userAuthorizedCalendarAttendees([], ["x"])).toEqual({
      attendees: undefined,
      notAdded: [],
    });
  });
});
