/** The planner hears which Stage-1 operations it already holds, so it does not spend a round loading them. */
import {
  ChannelType,
  type IAgentRuntime,
  type Memory,
  ModelType,
  ResponseHandlerFieldRegistry,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS } from "../../runtime/builtin-field-evaluators";
import { runV5MessageRuntimeStage1 } from "./pipeline";

const id = (value: string) =>
  `00000000-0000-4000-8000-${value.padStart(12, "0")}` as UUID;

describe("Stage-1 operations already on the planner wire", () => {
  async function plannerRequest(candidateActionNames: string[]) {
    const state: State = { values: {}, data: {}, text: "" };
    const message: Memory = {
      id: id("1"),
      entityId: id("2"),
      agentId: id("3"),
      roomId: id("4"),
      content: {
        text: "jot this down: buy bike lights saturday",
        source: "test",
        channelType: ChannelType.DM,
      },
    };
    const fields = new ResponseHandlerFieldRegistry();
    for (const field of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
      fields.register(field);
    const plannerRequests: string[] = [];
    const runtime = {
      agentId: id("3"),
      character: { name: "Test Agent", system: "Be concise.", bio: "Test." },
      actions: [
        {
          name: "NOTE_SAVE",
          similes: ["NOTES"],
          description: "Save a durable note.",
          contexts: ["general"],
          parameters: [{ name: "body", schema: { type: "string" } }],
          validate: async () => true,
          handler: vi.fn(async () => ({ success: true, text: "Saved." })),
        },
      ],
      providers: [],
      getService: vi.fn(() => null),
      getRoom: vi.fn(async () => ({
        id: message.roomId,
        agentId: id("3"),
        type: ChannelType.DM,
        source: "test",
      })),
      getWorld: vi.fn(async () => null),
      getModelRegistrations: vi.fn(() => []),
      composeState: vi.fn(async () => structuredClone(state)),
      runActionsByMode: vi.fn(async () => undefined),
      emitEvent: vi.fn(async () => undefined),
      reportError: vi.fn(),
      getSetting: vi.fn(),
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        trace: vi.fn(),
      },
      responseHandlerFieldRegistry: fields,
      responseHandlerFieldEvaluators: fields.list(),
      responseHandlerEvaluators: [],
      useModel: vi.fn(async (type: string, request: object) => {
        if (type === ModelType.RESPONSE_HANDLER && plannerRequests.length === 0)
          return {
            text: "",
            toolCalls: [
              {
                id: "handle",
                name: "HANDLE_RESPONSE",
                arguments: {
                  shouldRespond: "RESPOND",
                  contexts: ["general"],
                  intents: ["save a note: buy bike lights saturday"],
                  candidateActionNames,
                  contextRequests: [],
                  replyText: "",
                  replyEffectStatus: "pending",
                  facts: [],
                  relationships: [],
                  addressedTo: [],
                  emotion: "none",
                },
              },
            ],
          };
        if (type === ModelType.RESPONSE_HANDLER)
          return JSON.stringify({
            decision: "FINISH",
            success: true,
            thought: "Handled.",
            messageToUser: "Handled.",
          });
        if (type !== ModelType.ACTION_PLANNER)
          throw new Error(`Unexpected model ${type}`);
        plannerRequests.push(JSON.stringify(request));
        // Only the first planner request is under test.
        throw new Error("stop after the first planner request");
      }),
    } as unknown as IAgentRuntime;
    await runV5MessageRuntimeStage1({
      runtime,
      message,
      state,
      responseId: id("5"),
    }).catch(() => undefined);
    return plannerRequests[0] ?? "";
  }

  it.each([["NOTE_SAVE"], ["NOTES"]])(
    "names the held operation for a %s hint",
    async (hint) => {
      const request = await plannerRequest([hint]);
      expect(request).toContain(
        "Already in your tool list with complete schemas: NOTE_SAVE. Loading them through DISCOVER_ACTIONS changes nothing.",
      );
    },
  );

  it("adds nothing when Stage 1 named no held operation", async () => {
    const request = await plannerRequest(["CALENDAR_CREATE_EVENT"]);
    expect(request).not.toBe("");
    expect(request).not.toContain("Already in your tool list");
  });
});
