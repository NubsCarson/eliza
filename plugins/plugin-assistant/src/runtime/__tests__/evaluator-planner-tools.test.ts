/**
 * Live 2026-10-07 (step-1791393701819-vx66yx): the evaluator finished an
 * owner's build request with "no shell, no repo clone, no deploy action" while
 * TERMINAL_SHELL was in the planner's tool list. It judged capability from the
 * recorded steps alone. The planner's live tool names now reach its decision
 * state.
 */
import { describe, expect, it } from "vitest";
import { runPlannerLoop } from "../planner-loop";

describe("evaluator capability evidence", () => {
  it("shows the evaluator the tools the planner can call", async () => {
    const evaluatorRequests: string[] = [];
    let plannerCalls = 0;
    const result = await runPlannerLoop({
      runtime: {
        useModel: async (_type: unknown, request: Record<string, unknown>) => {
          if (request.responseSchema && !request.tools) {
            evaluatorRequests.push(JSON.stringify(request.messages));
            return JSON.stringify({
              success: true,
              decision: "FINISH",
              thought: "Read the repo.",
              messageToUser: "read it. building next.",
            });
          }
          if (++plannerCalls > 1) throw new Error("Unexpected planner call");
          return {
            text: "",
            toolCalls: [
              {
                id: "fetch",
                name: "WEB_FETCH",
                arguments: {
                  url: "https://github.com/mutedjapandi/eliza-plugin-homonym",
                  eliza_turn_scope: "final",
                },
              },
            ],
          };
        },
      },
      context: {
        id: "build-request",
        events: [
          {
            id: "stage1",
            type: "message_handler",
            source: "message-service",
            metadata: {
              plan: {
                contexts: ["general"],
                intents: ["build and deploy an explainer page for the plugin"],
                candidateActions: ["TERMINAL_SHELL"],
              },
            },
          },
        ],
      },
      tools: ["WEB_FETCH", "TERMINAL_SHELL", "DISCOVER_ACTIONS", "REPLY"].map(
        (name) => ({
          name,
          description: `${name} tool.`,
          parameters: { type: "object", properties: {} },
        }),
      ),
      executeToolCall: async () => ({
        success: true,
        text: "GitHub - mutedjapandi/eliza-plugin-homonym",
      }),
    });
    expect(plannerCalls).toBeGreaterThan(0);
    expect(evaluatorRequests.length).toBeGreaterThan(0);
    expect(evaluatorRequests[0]).toContain(
      'Planner tools this turn: [\\"WEB_FETCH\\",\\"TERMINAL_SHELL\\",\\"DISCOVER_ACTIONS\\"]',
    );
    expect(result.status).toBe("finished");
  }, 20_000);
});
