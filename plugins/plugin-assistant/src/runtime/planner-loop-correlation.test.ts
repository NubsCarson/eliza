import { describe, expect, it } from "vitest";
import { malformedCallSupersededBy } from "./planner-loop.ts";

function supersedes(failedQuery: string, correctedText: string): boolean {
  return malformedCallSupersededBy(
    { name: "MEMORY", params: { action: "create", query: failedQuery } },
    undefined,
    { name: "MEMORY", params: { action: "create", text: correctedText } },
  );
}

describe("malformed-call prose correlation", () => {
  it("reads a contraction as one word with or without its apostrophe", () => {
    expect(supersedes("dont forget the milk", "Don't forget the milk.")).toBe(
      true,
    );
  });

  it("keeps combining marks inside a word", () => {
    // किताब (book) and कातिब (scribe) share their consonants and differ only
    // in vowel signs, so cutting at the marks would make them the same word.
    expect(supersedes("किताब पढ़ो", "किताब पढ़ो")).toBe(true);
    expect(supersedes("किताब पढ़ो", "कातिब पढ़ो")).toBe(false);
  });
});
