import { describe, expect, it } from "vitest";
import {
  boundEvaluatorActionResults,
  EVALUATOR_ACTION_RESULT_FIELD_CHARS,
} from "./evaluator-action-results.ts";

describe("boundEvaluatorActionResults", () => {
  it("keeps short fields exact and excerpts long ones without splitting a code point", () => {
    // Both cuts land inside a surrogate pair.
    const long = `a${"😀".repeat(EVALUATOR_ACTION_RESULT_FIELD_CHARS)}b`;
    const result = {
      success: false,
      error: "short failure",
      data: { actionName: "WEB_FETCH", pages: [long], status: 500 },
    };
    const [bounded] = boundEvaluatorActionResults([result], "message-1");
    const pages = (bounded.data as { pages: string[] }).pages;
    expect(bounded.error).toBe("short failure");
    expect(bounded.data?.status).toBe(500);
    expect(pages[0].length).toBeLessThan(
      EVALUATOR_ACTION_RESULT_FIELD_CHARS + 200,
    );
    expect(pages[0]).toMatch(
      /\n\[\d+ of 6002 characters omitted from this excerpt; the complete value stays in the stored action results of message message-1\]\n/,
    );
    expect(pages[0].isWellFormed()).toBe(true);
    expect(result.data.pages[0]).toBe(long);
  });
});
