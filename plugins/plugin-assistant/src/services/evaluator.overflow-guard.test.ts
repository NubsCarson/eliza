import type { ActionResult, IAgentRuntime } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { renderActionResultsForModel } from "../runtime/planner-rendering.ts";
import {
  DEFAULT_POST_TURN_EVALUATOR_RESULT_MAX_CHARS,
  resolvePostTurnEvaluatorResultMaxChars,
  schemaRequestLooksUnsupported,
} from "./evaluator.ts";

describe("Evaluator action-result truncation and schema error classification", () => {
  it("truncates oversized action results to stay within maxResultChars and maxTotalChars", () => {
    const hugeContact: ActionResult = {
      success: true,
      text: `## Identity\nName: yikesawjeez\nAliases: yikeserino\n${"z".repeat(120_000)}`,
      data: { actionName: "CONTACT_READ", payload: "w".repeat(80_000) },
    };

    const rendered = renderActionResultsForModel([hugeContact], {
      maxResultChars: 6_000,
      maxTotalChars: 18_000,
    });

    expect(rendered.text.length).toBeLessThanOrEqual(6_200);
    expect(rendered.text).toContain("[truncated;");
    expect(rendered.stats.pagesOmitted).toBeGreaterThan(0);
  });

  it("resolves POST_TURN_EVALUATOR_RESULT_MAX_CHARS with 6000 default", () => {
    const withDefault = {
      getSetting: () => undefined,
    } as unknown as IAgentRuntime;
    expect(resolvePostTurnEvaluatorResultMaxChars(withDefault)).toBe(
      DEFAULT_POST_TURN_EVALUATOR_RESULT_MAX_CHARS,
    );

    const withOverride = {
      getSetting: (key: string) =>
        key === "POST_TURN_EVALUATOR_RESULT_MAX_CHARS" ? "4500" : undefined,
    } as unknown as IAgentRuntime;
    expect(resolvePostTurnEvaluatorResultMaxChars(withOverride)).toBe(4500);
  });

  it("never classifies context-length, token-overflow, or rate-limit 400/429 errors as schema unsupported", () => {
    expect(
      schemaRequestLooksUnsupported(
        new Error(
          "Bad Request: Please reduce the length of the messages or completion. Current length is 138450 while limit is 131072",
        ),
      ),
    ).toBe(false);

    const sdkWrappedOverflow = Object.assign(new Error("Bad Request"), {
      statusCode: 400,
      responseBody: JSON.stringify({
        message:
          "Please reduce the length of the messages or completion. Current length is 138450 while limit is 131072",
        type: "invalid_request_error",
      }),
    });
    expect(schemaRequestLooksUnsupported(sdkWrappedOverflow)).toBe(false);

    const rateLimitError = Object.assign(new Error("Bad Request: rate limit"), {
      statusCode: 429,
    });
    expect(schemaRequestLooksUnsupported(rateLimitError)).toBe(false);

    expect(
      schemaRequestLooksUnsupported(
        new Error("Bad Request: json_schema is not supported for this model"),
      ),
    ).toBe(true);

    expect(schemaRequestLooksUnsupported(new Error("Bad Request"))).toBe(true);
  });
});
