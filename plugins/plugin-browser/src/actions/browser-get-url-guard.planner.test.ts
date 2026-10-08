/**
 * A rejected BROWSER_GET {url} is a read miss: routed through the executor and
 * the planner loop it carries readOnlyOperation and no failureProvenance, so a
 * later successful tool keeps the evaluator's answer.
 */

import {
  executePlannedToolCall,
  type GenerateTextResult,
  type IAgentRuntime,
  type Memory,
  type PlannerToolResult,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  actionResultToPlannerToolResult,
  runPlannerLoop,
} from "../../../plugin-assistant/src/runtime/planner-loop.ts";
import { browserAction } from "./browser.js";

const WEATHER_URL = "https://example.com/weather.json";
const REQUEST = "What is the weather right now?";
const CLEAN_REPLY = "45F and patchy rain.";
const NARRATED_REPLY = "synthesis after a failed step";

const AGENT_ID = "browser-guard-agent";

function executorRuntime(): IAgentRuntime {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return {
    agentId: AGENT_ID,
    actions: promoteSubactionsToActions(browserAction),
    getSetting: () => null,
    // No browser service: the guard must answer before any dispatch.
    getService: () => null,
    logger,
  } as unknown as IAgentRuntime;
}

describe("BROWSER get+url guard in the planner loop", () => {
  it("a rejected get+url read does not force a failure synthesis", async () => {
    // Both calls are declared final in one planning response.
    const plan: GenerateTextResult = {
      text: "",
      toolCalls: [
        {
          id: "browser-get",
          name: "BROWSER_GET",
          arguments: { url: WEATHER_URL, eliza_turn_scope: "final" },
        },
        {
          id: "fetch",
          name: "WEB_FETCH",
          arguments: { url: WEATHER_URL, eliza_turn_scope: "final" },
        },
      ],
    };
    // Any later call is the forced failure-aware synthesis.
    const synthesis: GenerateTextResult = {
      text: NARRATED_REPLY,
      toolCalls: [],
    };
    const useModel = vi.fn(async () =>
      useModel.mock.calls.length === 1 ? plan : synthesis,
    );
    const executed: Record<string, PlannerToolResult> = {};
    let evaluations = 0;
    const result = await runPlannerLoop({
      runtime: { useModel, logger: { warn: vi.fn(), debug: vi.fn() } },
      context: {
        id: "browser-get-url-guard",
        events: [
          {
            id: "request",
            type: "message",
            source: "user",
            createdAt: 1,
            content: REQUEST,
          },
        ],
      },
      tools: [
        {
          name: "BROWSER_GET",
          description: "Read an element on the current browser page.",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "WEB_FETCH",
          description: "Fetch one URL's contents.",
          parameters: { type: "object", properties: {} },
        },
      ],
      executeToolCall: async (call) => {
        const toolResult =
          call.name === "BROWSER_GET"
            ? actionResultToPlannerToolResult(
                await executePlannedToolCall(
                  executorRuntime(),
                  {
                    message: {
                      // The agent's own turn passes BROWSER's OWNER gate
                      // without a role store.
                      entityId: AGENT_ID,
                      roomId: "browser-guard-room",
                      content: { text: REQUEST },
                    } as Memory,
                    activeContexts: ["web"],
                    userRoles: ["OWNER"],
                  },
                  call,
                ),
              )
            : {
                // WEB_FETCH's planner-facing result: no user-facing text.
                success: true,
                text: '{"temp_F":"45"}',
                data: { actionName: "WEB_FETCH", kind: "text", status: 200 },
              };
        executed[call.name] = toolResult;
        return toolResult;
      },
      evaluate: async () =>
        ++evaluations === 1
          ? {
              success: false,
              decision: "NEXT_RECOMMENDED",
              thought: "The browser read was rejected; run the queued fetch.",
              recommendedToolCallId: "fetch",
              requestFullyCovered: false,
            }
          : {
              success: true,
              decision: "FINISH",
              thought: "The fetched observation answers the weather request.",
              messageToUser: CLEAN_REPLY,
              requestFullyCovered: true,
            },
    });

    expect(executed.BROWSER_GET?.success).toBe(false);
    // No typed not_started rejection: that shape drops the queued WEB_FETCH.
    expect(executed.BROWSER_GET?.failureProvenance).toBeUndefined();
    expect(executed.WEB_FETCH?.success).toBe(true);
    expect(evaluations).toBe(2);
    expect(result.status).toBe("finished");
    expect(result.finalMessage).toBe(CLEAN_REPLY);
    // Only the planning call: no failure-aware synthesis pass.
    expect(useModel).toHaveBeenCalledTimes(1);
  });
});
