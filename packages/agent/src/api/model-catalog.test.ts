/** Verifies the static Claude coding entries POST /api/models/config validates against. */
import { describe, expect, it } from "vitest";
import { buildModelCatalog, CODING_MODEL_DEFAULTS } from "./model-catalog.ts";

const FULL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

function claudeCodingEntry(id: string) {
  return buildModelCatalog({ env: {}, readFile: () => "" }).providers[
    "claude-coding"
  ]?.find((entry) => entry.id === id);
}

describe("model catalog: Claude coding models", () => {
  it.each(["claude-fable-5-1", "claude-opus-5-5"])(
    "lists %s with the full effort range",
    (id) => {
      expect(claudeCodingEntry(id)).toMatchObject({
        efforts: FULL_EFFORTS,
        defaultEffort: "xhigh",
        roles: ["coding"],
      });
    },
  );

  it("lists claude-sonnet-5-5 with efforts capped at high", () => {
    const entry = claudeCodingEntry("claude-sonnet-5-5");
    expect(entry?.efforts).toEqual(["low", "medium", "high"]);
    expect(entry?.defaultEffort).toBeUndefined();
  });

  it("defaults the claude coding backend to a cataloged claude-opus-5-5", () => {
    expect(CODING_MODEL_DEFAULTS.claude).toBe("claude-opus-5-5");
    expect(claudeCodingEntry(CODING_MODEL_DEFAULTS.claude)).toBeDefined();
  });
});
