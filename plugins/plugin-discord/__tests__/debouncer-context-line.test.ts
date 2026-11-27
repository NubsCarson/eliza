import { describe, expect, it } from "vitest";
import { formatDebouncedContextLine } from "../discord-events.ts";

describe("formatDebouncedContextLine", () => {
  it("collapses multi-paragraph folded messages so [Recent channel context] cannot split on internal blank lines", () => {
    const foldedLine = formatDebouncedContextLine(
      "yikesawjeez",
      "first paragraph\n\nhey nubs second paragraph\r\n\r\nthird line",
    );
    expect(foldedLine).toBe(
      "yikesawjeez: first paragraph hey nubs second paragraph third line",
    );
    expect(foldedLine).not.toContain("\n");

    const anchorText = "and what's my display name now?";
    const combined = `[Recent channel context]\n${foldedLine}\n\n${anchorText}`;
    const sep = combined.indexOf("\n\n");
    expect(sep).toBeGreaterThan(0);
    expect(combined.slice(sep + 2)).toBe(anchorText);
  });
});
