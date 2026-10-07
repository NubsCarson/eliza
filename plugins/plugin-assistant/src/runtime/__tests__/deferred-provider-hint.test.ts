/**
 * Live 2026-10-07 (step-1791353579584-dfg5v0): the per-turn hint told the
 * planner to restore deferred providers "before using their syntax"; the
 * planner restored FACTS twice for "the exact WEB_FETCH/WEB_SEARCH syntax" and
 * the repeated read ended the turn.
 */
import type { ContextObject } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";

const context = {
  id: "deferred-provider-hint",
  metadata: { providerDiscoveryEnabled: true },
  events: [
    {
      id: "provider:FACTS",
      type: "provider",
      name: "FACTS",
      text: `FACTS\n${"remembered fact about the owner. ".repeat(40)}`,
      discoveryText: "FACTS: 40 remembered facts; restore to read them.",
    },
  ],
} as unknown as ContextObject;

describe("deferred provider hint", () => {
  it("does not send the planner to providers for tool syntax", async () => {
    const requests: string[] = [];
    await runPlannerLoop({
      runtime: {
        useModel: async (_type: unknown, params: { messages: unknown }) => {
          requests.push(JSON.stringify(params.messages));
          return {
            text: "",
            toolCalls: [
              {
                id: "reply",
                name: "REPLY",
                arguments: { text: "checked.", eliza_turn_scope: "final" },
              },
            ],
          };
        },
      },
      context,
      tools: [
        {
          name: "WEB_SEARCH",
          description: "Search the web.",
          parameters: { type: "object", properties: {} },
        },
      ],
      executeToolCall: async () => ({ success: true }),
    });
    const request = requests[0] ?? "";
    const start = request.indexOf("Deferred provider references:");
    expect(start).toBeGreaterThanOrEqual(0);
    const hint = request.slice(
      start,
      request.indexOf("No read is needed", start),
    );
    expect(hint).not.toContain("syntax");
    expect(hint).toContain(
      "They never contain tool names, parameters or schemas",
    );
  });
});
