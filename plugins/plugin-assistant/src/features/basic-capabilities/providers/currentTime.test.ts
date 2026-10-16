/**
 * CURRENT_TIME contract tests prove device-first local rendering and honest
 * agent/host reference fallbacks at deterministic DST and date boundaries.
 */

import type { IAgentRuntime, Memory } from "@elizaos/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentTimeProvider, resolveMessageTimeZone } from "./currentTime.ts";

const OWNER_ENTITY_ID = "00000000-0000-0000-0000-0000000000a1";
const GUEST_ENTITY_ID = "00000000-0000-0000-0000-0000000000b2";

function runtime(timeZone?: string, ownerEntityId?: string): IAgentRuntime {
  return {
    getSetting: (key: string) => {
      if (key === "TIMEZONE") return timeZone;
      if (key === "ELIZA_ADMIN_ENTITY_ID") return ownerEntityId ?? null;
      return null;
    },
  } as IAgentRuntime;
}

function message(
  uiTimeZone?: unknown,
  entityId: string = OWNER_ENTITY_ID,
): Memory {
  return {
    entityId,
    content: {
      text: "what time is it for me?",
      ...(uiTimeZone !== undefined ? { metadata: { uiTimeZone } } : {}),
    },
  } as Memory;
}

describe("currentTimeProvider", () => {
  afterEach(() => vi.useRealTimers());

  it("uses the active device as the sender-local clock across a date boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-05T02:41:04.618Z"));
    const result = await currentTimeProvider.get(
      runtime("Europe/Paris"),
      message("America/Los_Angeles"),
      {} as never,
    );

    expect(result.data).toEqual({
      iso: "2026-08-05T02:41:04.618Z",
      date: "2026-08-04",
      time: "19:41:04",
      dayOfWeek: "Tuesday",
      humanReadable: "Tuesday, August 4, 2026 at 7:41:04 PM PDT",
      unixTimestamp: 1785897664,
      timeZone: "America/Los_Angeles",
      userTimeZone: "America/Los_Angeles",
      timeZoneOrigin: "device",
    });
    expect(result.values).toEqual({
      currentTime: "2026-08-05T02:41:04.618Z",
      currentDate: "2026-08-04",
      dayOfWeek: "Tuesday",
      unixTimestamp: 1785897664,
      timeZone: "America/Los_Angeles",
      userTimeZone: "America/Los_Angeles",
      timeZoneOrigin: "device",
    });
    expect(result.text).toContain("Tuesday, August 4, 2026 at 7:41:04 PM PDT");
    expect(result.text).toContain("ISO: 2026-08-04T19:41:04-07:00");
    expect(result.text).toContain("America/Los_Angeles");
    expect(result.text).not.toContain("Europe/Paris");
    expect(result.text).not.toMatch(/[\r\n]/);
  });

  it("lets a traveling device override the configured reference timezone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T09:30:00.000Z"));
    const result = await currentTimeProvider.get(
      runtime("America/New_York"),
      message("America/Los_Angeles"),
      {} as never,
    );

    expect(result.data).toMatchObject({
      time: "01:30:00",
      timeZone: "America/Los_Angeles",
      timeZoneOrigin: "device",
    });
    expect(result.text).toContain("Sunday, November 1, 2026 at 1:30:00 AM PST");
    expect(result.text).toContain("ISO: 2026-11-01T01:30:00-08:00");
  });

  it.each([
    ["2026-03-08T09:59:59.000Z", "1:59:59 AM PST", "2026-03-08T01:59:59-08:00"],
    ["2026-03-08T10:00:00.000Z", "3:00:00 AM PDT", "2026-03-08T03:00:00-07:00"],
  ])(
    "retains the instant and DST offset at %s",
    async (instant, localTime, localIso) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(instant));
      const result = await currentTimeProvider.get(
        runtime(),
        message("America/Los_Angeles"),
        {} as never,
      );
      expect(result.text).toContain(`ISO: ${localIso}`);
      expect(result.text).toContain(`Sunday, March 8, 2026 at ${localTime}`);
      expect(result.text).toContain("America/Los_Angeles");
      expect(result.text).not.toMatch(/[\r\n]/);
    },
  );

  it.each([
    [
      "2026-10-14T04:45:20.000Z",
      "Tuesday, October 13, 2026 at 9:45:20 PM PDT",
      "2026-10-13T21:45:20-07:00",
      "2026-10-14",
    ],
    [
      "2026-10-13T16:45:20.000Z",
      "Tuesday, October 13, 2026 at 9:45:20 AM PDT",
      "2026-10-13T09:45:20-07:00",
      "2026-10-14",
    ],
  ])(
    "gives the owner's local date, not the UTC date, at %s",
    async (instant, humanReadable, localIso, absentDate) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(instant));
      const result = await currentTimeProvider.get(
        runtime("America/Los_Angeles", OWNER_ENTITY_ID),
        message(),
        {} as never,
      );
      expect(result.text).toBe(
        `${humanReadable} (America/Los_Angeles), ISO: ${localIso}`,
      );
      expect(result.text).not.toContain(absentDate);
      expect(result.values?.currentTime).toBe(instant);
    },
  );

  it("renders the reference clock with its offset when the sender's zone is unknown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T04:45:20.000Z"));
    const result = await currentTimeProvider.get(
      runtime("America/Los_Angeles", OWNER_ENTITY_ID),
      message(undefined, GUEST_ENTITY_ID),
      {} as never,
    );
    expect(result.text).toBe(
      "Agent time: Tuesday, October 13, 2026 at 9:45:20 PM PDT (America/Los_Angeles), ISO: 2026-10-13T21:45:20-07:00; user timezone unknown.",
    );
  });

  it("renders midnight as hour 00 and UTC as +00:00", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T00:00:05.000Z"));
    const result = await currentTimeProvider.get(
      runtime(),
      message("UTC"),
      {} as never,
    );
    expect(result.text).toContain("ISO: 2026-10-14T00:00:05+00:00");
  });

  it.each([
    ["no offset part", []],
    [
      "an offset with seconds",
      [{ type: "timeZoneName", value: "GMT+00:19:32" }],
    ],
  ] as const)(
    "falls back to the UTC instant when Intl gives %s",
    async (_case, parts) => {
      // Fake timers replace Intl.DateTimeFormat, so this case keeps real time.
      vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockReturnValue([
        ...parts,
      ]);
      try {
        const result = await currentTimeProvider.get(
          runtime(),
          message("America/Los_Angeles"),
          {} as never,
        );
        expect(result.text).toMatch(
          /, ISO: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
        expect(result.text).not.toContain("undefined");
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it("presents the configured TIMEZONE as the owner's zone when the owner sends without a device zone", async () => {
    // Live 2026-09-05: "user timezone unknown" made the planner emit UTC
    // day bounds and "Z" instants for a Pacific owner's calendar even though
    // TIMEZONE=America/Los_Angeles was configured by that owner.
    const result = await currentTimeProvider.get(
      runtime("Europe/Paris", OWNER_ENTITY_ID),
      message(),
      {} as never,
    );

    expect(result.data).toMatchObject({
      timeZone: "Europe/Paris",
      userTimeZone: "Europe/Paris",
      timeZoneOrigin: "agent-setting",
    });
    expect(result.text).toContain("Europe/Paris");
    expect(result.text).not.toContain("user timezone unknown");
    expect(result.text).not.toContain("Agent time:");
    expect(result.text).not.toMatch(/[\r\n]/);
  });

  it("keeps the configured TIMEZONE as a reference clock for a sender who is not the owner", async () => {
    // A group-room participant may live anywhere; the operator's zone is not
    // evidence of theirs.
    const result = await currentTimeProvider.get(
      runtime("Europe/Paris", OWNER_ENTITY_ID),
      message(undefined, GUEST_ENTITY_ID),
      {} as never,
    );
    expect(result.data).toMatchObject({
      timeZone: "Europe/Paris",
      userTimeZone: null,
      timeZoneOrigin: "agent-setting",
    });
    expect(result.text).toContain("user timezone unknown");
    expect(result.text).toContain("Agent time:");
    expect(result.text).not.toContain("User local time:");
    expect(result.text).not.toMatch(/[\r\n]/);
  });

  it("labels the host clock as server time when no trusted sender zone exists", async () => {
    const result = await currentTimeProvider.get(
      runtime(),
      message(),
      {} as never,
    );
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

    expect(result.data).toMatchObject({
      timeZone: host,
      userTimeZone: null,
      timeZoneOrigin: "host",
    });
    expect(result.text).toContain("user timezone unknown");
    expect(result.text).toContain("Server time:");
    expect(result.text).not.toContain("User local time:");
    expect(result.text).not.toMatch(/[\r\n]/);
  });

  it.each(["Mars/Olympus_Mons", "\nUTC\rspoof", "", 42])(
    "rejects invalid device timezone %j",
    async (invalid) => {
      const result = await currentTimeProvider.get(
        runtime("Asia/Tokyo"),
        message(invalid),
        {} as never,
      );
      expect(result.data).toMatchObject({
        timeZone: "Asia/Tokyo",
        userTimeZone: null,
        timeZoneOrigin: "agent-setting",
      });
      if (typeof invalid === "string" && invalid.length > 0) {
        expect(result.text).not.toContain(String(invalid));
      }
    },
  );
});

describe("resolveMessageTimeZone", () => {
  it("preserves device then setting then host precedence", () => {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    expect(resolveMessageTimeZone(runtime("UTC"), message("Asia/Tokyo"))).toBe(
      "Asia/Tokyo",
    );
    expect(resolveMessageTimeZone(runtime("Europe/Paris"), message())).toBe(
      "Europe/Paris",
    );
    expect(resolveMessageTimeZone(runtime(), message())).toBe(host);
  });
});
