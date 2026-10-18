import { describe, expect, it } from "vitest";
import { timeZoneOffsetAt } from "../src/utils/time-zone.ts";

describe("timeZoneOffsetAt", () => {
	it("renders UTC as +00:00", () => {
		expect(timeZoneOffsetAt(new Date("2026-01-15T12:00:00Z"), "UTC")).toBe(
			"+00:00",
		);
	});

	it("renders a negative offset", () => {
		expect(
			timeZoneOffsetAt(new Date("2026-01-15T12:00:00Z"), "America/New_York"),
		).toBe("-05:00");
	});

	it("returns undefined for a historical seconds offset", () => {
		expect(
			timeZoneOffsetAt(new Date("1960-01-01T00:00:00Z"), "Africa/Monrovia"),
		).toBeUndefined();
	});
});
