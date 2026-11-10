/**
 * A reply whose unreceipted claim cannot be regrounded, on the real message
 * pipeline (AgentRuntime + SQLite; only models are deterministic handlers).
 * With no settled action the turn ends with the structured failure reply,
 * never the rejected claim and never a thrown turn.
 */

import { type Content, ModelType } from "@elizaos/core";
import { expect, it } from "vitest";
import { stage1Response } from "../__tests__/stage1/fixtures.ts";
import { createRealRuntimeHarness } from "./__tests__/real-runtime-harness.ts";

const CLAIM = "cancelled the stretch reminder";
const FAILURE_REPLY = "sorry, i couldn't get that done. want to try again?";

it("ends an unregroundable reply with the failure reply when no action settled", async () => {
  const h = await createRealRuntimeHarness(() =>
    stage1Response({
      replyText: CLAIM,
      extra: { replyEffectStatus: "non_applied" },
    }),
  );
  const reviews: string[] = [];
  h.runtime.registerModel(
    ModelType.TEXT_SMALL,
    async (_runtime, params) => {
      if (!params.prompt.startsWith("Review recovered reply grounding.")) {
        return JSON.stringify({
          response: "i couldn't find a stretch reminder to cancel",
          effectReceiptIds: [],
        });
      }
      reviews.push(params.prompt);
      // Every rewrite is judged ungrounded, so recovery cannot settle.
      return JSON.stringify({
        grounded: false,
        claims: [
          {
            quote: CLAIM,
            actor: "assistant",
            change: true,
            supported: false,
            evidence: "",
          },
        ],
      });
    },
    "deterministic-test",
  );
  const failurePrompts: string[] = [];
  h.runtime.registerModel(
    ModelType.TEXT_LARGE,
    async (_runtime, params) => {
      failurePrompts.push(String(params.prompt));
      return FAILURE_REPLY;
    },
    "deterministic-test",
  );
  const delivered: Content[] = [];
  await h.service.handleMessage(
    h.runtime,
    h.makeMessage("cancel the stretch reminder"),
    async (content) => {
      delivered.push(content);
      return [];
    },
  );
  // Recovery and its single degrade both ran before the turn gave up.
  expect(reviews).toHaveLength(2);
  // The rejected draft is rewrite input; no review receives it as evidence.
  expect(reviews.some((prompt) => prompt.includes('"rejectedReply"'))).toBe(
    false,
  );
  expect(failurePrompts).toHaveLength(1);
  expect(delivered.map((content) => content.text)).toEqual([FAILURE_REPLY]);
});
