/**
 * The get+url guard's rejection through the real executor and planner loop.
 *
 * Live 2026-10-07 (trajectory step-1791343259518-rcbqik): the planner batched
 * BROWSER_GET {url} with WEB_FETCH {url} for a weather question. The guard
 * rejected the read before dispatch, WEB_FETCH answered, and the evaluator
 * finished with a clean reply — which the loop replaced with a forced
 * failure-aware synthesis ("first shot missed on the browser…", +19K tokens)
 * because the rejection carried no read-only marker.
 */

import {
  executePlannedToolCall,
  type GenerateTextResult,
  type IAgentRuntime,
  type Memory,
  type PlannerToolCall,
  type PlannerToolResult,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  actionResultToPlannerToolResult,
  runPlannerLoop,
} from "../../../plugin-assistant/src/runtime/planner-loop.ts";
import { browserAction } from "./browser.js";

const WTTR_URL = "https://wttr.in/reykjavik?format=j1";
const CLEAN_REPLY =
  "reykjavik right now: 45f, feels like 39f, patchy rain nearby. wind 11 mph from the south, 73% humidity.";
const NARRATED_REPLY =
  "first shot missed on the browser, but the live check after that cleared.";

const AGENT_ID = "browser-guard-agent";
const actions = promoteSubactionsToActions(browserAction);

function executorRuntime(): IAgentRuntime {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return {
    agentId: AGENT_ID,
    actions,
    getSetting: () => null,
    // No browser service: the guard must answer before any dispatch.
    getService: () => null,
    logger,
  } as unknown as IAgentRuntime;
}

async function executeBrowserGet(
  call: PlannerToolCall,
): Promise<PlannerToolResult> {
  const result = await executePlannedToolCall(
    executorRuntime(),
    {
      message: {
        // The agent's own turn passes BROWSER's OWNER gate without a role store.
        entityId: AGENT_ID,
        roomId: "browser-guard-room",
        content: { text: "what's the weather in reykjavik right now" },
      } as Memory,
      activeContexts: ["web"],
      userRoles: ["OWNER"],
    },
    call,
  );
  return actionResultToPlannerToolResult(result);
}

async function runWeatherTurn(
  project: (result: PlannerToolResult) => PlannerToolResult,
) {
  // The live planner batch: both calls declared final in one response.
  const plan: GenerateTextResult = {
    text: "",
    toolCalls: [
      {
        id: "browser-get",
        name: "BROWSER_GET",
        arguments: { url: WTTR_URL, eliza_turn_scope: "final" },
      },
      {
        id: "fetch",
        name: "WEB_FETCH",
        arguments: {
          url: WTTR_URL,
          extract: "current_condition[0]",
          eliza_turn_scope: "final",
        },
      },
    ],
  };
  // Any later call is the forced failure-aware synthesis.
  const synthesis: GenerateTextResult = { text: NARRATED_REPLY, toolCalls: [] };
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
          content: "what's the weather in reykjavik right now",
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
          ? project(await executeBrowserGet(call))
          : {
              // WEB_FETCH's planner-facing result: no user-facing text.
              success: true,
              text: '{"current_condition":[{"temp_F":"45","FeelsLikeF":"39"}]}',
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
  return { result, useModel, executed, evaluations };
}

describe("BROWSER get+url guard in the planner loop", () => {
  it("keeps the evaluator's answer after a later fetch succeeds", async () => {
    const { result, useModel, executed, evaluations } = await runWeatherTurn(
      (toolResult) => toolResult,
    );
    // The executor binds the virtual's name but keeps the handler's marker.
    expect(executed.BROWSER_GET).toMatchObject({
      success: false,
      transcriptVisibility: "internal",
      text: expect.stringContaining("No read was dispatched"),
      data: { actionName: "BROWSER_GET", readOnlyOperation: true },
    });
    // No typed not_started rejection: that shape drops the queued WEB_FETCH.
    expect(executed.BROWSER_GET?.failureProvenance).toBeUndefined();
    expect(executed.WEB_FETCH?.success).toBe(true);
    expect(evaluations).toBe(2);
    expect(result.status).toBe("finished");
    expect(result.finalMessage).toBe(CLEAN_REPLY);
    // Only the planning call: no failure-aware synthesis pass.
    expect(useModel).toHaveBeenCalledTimes(1);
  });

  it("an unmarked rejection still forces the failure narration (control)", async () => {
    const { result, useModel, executed } = await runWeatherTurn(
      (toolResult) => ({
        ...toolResult,
        data: { actionName: toolResult.data?.actionName },
      }),
    );
    expect(executed.BROWSER_GET?.text).toContain("No read was dispatched");
    expect(executed.WEB_FETCH?.success).toBe(true);
    // The pre-fix shape: the clean answer is discarded for a synthesis pass.
    expect(result.finalMessage).toBe(NARRATED_REPLY);
    expect(useModel).toHaveBeenCalledTimes(2);
  });
});
