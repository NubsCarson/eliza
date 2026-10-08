/** Stage-1 outcome contract: requested outcomes reach the planner, which owns availability. */
import { ModelType, ResponseHandlerFieldRegistry } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "../__tests__/stage1/fixtures.js";
import {
  BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS,
  contextsFieldEvaluator,
  intentsFieldEvaluator,
  replyTextFieldEvaluator,
} from "./builtin-field-evaluators";

// Live 2026-10-07 (step-1791393687267-zg5nw7, Eliza Research): after "do you
// build web apps?", the owner said "make one explaining what ur thoughts are
// in that plugin". Stage 1 returned contexts ['simple'], intents [] and a
// reply that said a live page "would take me out of this chat". Stage 1 sees
// no action catalog, so its refusal was invented, and with no intent the
// planner never checked. The follow-up build then failed the same way.
describe("stage-1 outcome contract", () => {
  it("lists declined or deferred outcomes for the planner's availability check", () => {
    expect(intentsFieldEvaluator.description).toContain(
      "outcomes the reply would decline or defer; the planner checks availability",
    );
    expect(intentsFieldEvaluator.description).toContain(
      "Omit work awaiting clarification the supplied context cannot answer",
    );
  });

  it("never lets the reply assert that a capability is unavailable", () => {
    expect(replyTextFieldEvaluator.description).toContain(
      "Never state that a capability is unavailable; the planner checks availability.",
    );
    expect(replyTextFieldEvaluator.description).not.toContain(
      "capability refusal",
    );
  });

  it("keeps plain chat simple with no intents", () => {
    expect(intentsFieldEvaluator.description).toContain(
      "Empty for answers complete without execution.",
    );
    expect(contextsFieldEvaluator.description).toContain(
      "simple alone means a complete supplied-evidence answer with no pending runtime work",
    );
  });

  it.each([
    ["gm", "gm gm."],
    ["what's the capital of chile?", "Santiago."],
  ])("answers plain chat %j from stage 1 alone", async (text, replyText) => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], intents: [], replyText }),
    ]);
    const result = await runStage1({ runtime, message: makeMessage({ text }) });
    expect(result.kind).toBe("direct_reply");
    if (result.kind !== "direct_reply") return;
    expect(result.messageHandler.plan.contexts).toEqual(["simple"]);
    expect(result.messageHandler.plan.intents ?? []).toEqual([]);
    expect(result.result.responseContent?.text).toBe(replyText);
    expect(useModelCalls(runtime).map(([model]) => model)).toEqual([
      ModelType.RESPONSE_HANDLER,
    ]);
  });

  it("keeps every copy in lockstep and the composed schema bytes stable", () => {
    for (const field of [intentsFieldEvaluator, replyTextFieldEvaluator]) {
      expect(field.descriptionCompressed).toBe(field.description);
      expect(field.schema.description).toBe(field.description);
    }
    const signature = () => {
      const registry = new ResponseHandlerFieldRegistry();
      for (const field of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
        registry.register(field);
      return registry.composeSchemaSignature();
    };
    expect(signature()).toBe(signature());
  });
});
