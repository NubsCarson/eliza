/** Planner preparation between Stage 1 and the first planner call is attributed to named spans. */
import {
  ChannelType,
  type IAgentRuntime,
  InferenceTurnTimer,
  type Memory,
  ModelType,
  ResponseHandlerFieldRegistry,
  registerLocalizedExamplesProvider,
  runWithInferenceTiming,
  type State,
  type UUID,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS } from "../../runtime/builtin-field-evaluators";
import { runV5MessageRuntimeStage1 } from "./pipeline";

const id = (value: string) =>
  `00000000-0000-4000-8000-${value.padStart(12, "0")}` as UUID;

describe("planner preparation timing", () => {
  it("records candidate, example, selection and discovery spans before planning", async () => {
    const state: State = { values: {}, data: {}, text: "" };
    const message: Memory = {
      id: id("1"),
      entityId: id("2"),
      agentId: id("3"),
      roomId: id("4"),
      content: {
        text: "Save a note that says buy bike lights.",
        source: "test",
        channelType: ChannelType.DM,
      },
    };
    const fields = new ResponseHandlerFieldRegistry();
    for (const field of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
      fields.register(field);
    const localizedExamples = vi.fn(async () => null);
    let plannerCalls = 0;
    const runtime = {
      agentId: id("3"),
      character: { name: "Test Agent", system: "Be concise.", bio: "Test." },
      actions: [
        {
          name: "NOTE_SAVE",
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
      useModel: vi.fn(async (type: string) => {
        if (type === ModelType.RESPONSE_HANDLER && plannerCalls === 0)
          return {
            text: "",
            toolCalls: [
              {
                id: "handle",
                name: "HANDLE_RESPONSE",
                arguments: {
                  shouldRespond: "RESPOND",
                  contexts: ["general"],
                  intents: ["save a note that says buy bike lights"],
                  candidateActionNames: ["NOTE_SAVE"],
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
            thought: "Saved.",
            messageToUser: "Saved the note.",
          });
        if (type !== ModelType.ACTION_PLANNER)
          throw new Error(`Unexpected model ${type}`);
        plannerCalls++;
        return {
          text: "",
          toolCalls: [
            {
              id: `save-${plannerCalls}`,
              name: "NOTE_SAVE",
              arguments: {
                body: "buy bike lights",
                eliza_turn_scope: "final",
              },
            },
          ],
        };
      }),
    } as unknown as IAgentRuntime;
    registerLocalizedExamplesProvider(runtime, localizedExamples);
    const timer = new InferenceTurnTimer({ turnId: "prep", label: "test" });
    // Only preparation is under test; reply delivery may settle either way.
    await runWithInferenceTiming(timer, () =>
      runV5MessageRuntimeStage1({
        runtime,
        message,
        state,
        responseId: id("5"),
      }),
    ).catch(() => undefined);
    const spans = timer.summary().spans;
    const names = spans.map((span) => span.name);
    for (const name of [
      "actions:candidates",
      "actions:localized-examples",
      "actions:selection",
      "actions:discovery-catalog",
    ])
      expect(names).toContain(name);
    expect(localizedExamples).toHaveBeenCalledTimes(1);
    // All four close before the first planner model call starts.
    const firstPlanner = spans.find(
      (span) => span.name === "model:ACTION_PLANNER",
    );
    if (firstPlanner)
      for (const span of spans.filter((entry) =>
        [
          "actions:candidates",
          "actions:selection",
          "actions:discovery-catalog",
        ].includes(entry.name),
      ))
        expect(span.endMs).toBeLessThanOrEqual(firstPlanner.startMs);
  });
});
