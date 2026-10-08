/** Planner preparation between Stage 1 and the first planner call is attributed to named spans. */
import {
  InferenceTurnTimer,
  registerLocalizedExamplesProvider,
  runWithInferenceTiming,
  timeInferenceSpan,
} from "@elizaos/core";
import { ChannelType } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
} from "../../__tests__/stage1/fixtures.js";

describe("planner preparation timing", () => {
  it("records candidate, example, selection and discovery spans before planning", async () => {
    const runtime = makeRuntime([
      stage1Response({
        contexts: ["general"],
        intents: ["read the bike lights note"],
        candidateActionNames: ["NOTE_READ"],
        extra: { replyEffectStatus: "pending" },
      }),
      {
        text: "",
        toolCalls: [
          {
            id: "read",
            name: "NOTE_READ",
            arguments: { title: "bike lights", eliza_turn_scope: "final" },
          },
        ],
      },
      JSON.stringify({
        decision: "FINISH",
        success: true,
        thought: "Note read.",
        messageToUser: "The note says to buy bike lights on Saturday.",
      }),
    ]);
    runtime.actions = [
      {
        name: "NOTE_READ",
        description: "Read a saved note.",
        contexts: ["general"],
        parameters: [{ name: "title", schema: { type: "string" } }],
        validate: async () => true,
        handler: vi.fn(async () => ({
          success: true,
          text: "Buy bike lights on Saturday.",
        })),
      },
    ] as never;
    // The kernel's model dispatch times every call under this span name.
    const dispatch = runtime.useModel;
    runtime.useModel = ((...call: Parameters<typeof dispatch>) =>
      timeInferenceSpan(`model:${call[0]}`, () =>
        dispatch(...call),
      )) as typeof dispatch;
    const localizedExamples = vi.fn(async () => null);
    registerLocalizedExamplesProvider(runtime, localizedExamples);
    const timer = new InferenceTurnTimer({ turnId: "prep", label: "test" });
    await runWithInferenceTiming(timer, () =>
      runStage1({
        runtime,
        message: makeMessage({
          text: "What does my bike lights note say?",
          channelType: ChannelType.DM,
        }),
      }),
    );
    expect(localizedExamples).toHaveBeenCalledTimes(1);
    const spans = timer.summary().spans;
    const firstPlanner = spans.find(
      (span) => span.name === "model:ACTION_PLANNER",
    );
    if (!firstPlanner) throw new Error("Missing the planner model span");
    for (const name of [
      "actions:candidates",
      "actions:localized-examples",
      "actions:selection",
      "actions:discovery-catalog",
    ]) {
      const span = spans.find((entry) => entry.name === name);
      expect(span, name).toBeDefined();
      expect(span?.endMs, name).toBeLessThanOrEqual(firstPlanner.startMs);
    }
  });
});
