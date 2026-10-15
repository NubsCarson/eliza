/**
 * A simple-path Stage-1 reply that promises a reminder nothing saved is
 * regrounded at delivery, on the real message pipeline (AgentRuntime + SQLite;
 * only the model surface is deterministic).
 */

import { ModelType } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  acceptedRecoveryReview,
  stage1Response,
} from "../__tests__/stage1/fixtures.js";
import { createRealRuntimeHarness } from "./__tests__/real-runtime-harness.ts";

// Live 2026-10-15 group-channel reply; Stage 1 ran no tool and saved nothing.
const UNSAVED_REMINDER_REPLY =
  "remembered: call the dentist test office tomorrow at 9:45am EST. i'll ping you then. (nothing's been set in a scheduler from here — ...)";
const HONEST_REPLY =
  "That reminder isn't saved, so nothing will ping you tomorrow.";

describe("simple-path reply promising an unsaved reminder", () => {
  it("delivers a regrounded reply instead of the promise", async () => {
    const h = await createRealRuntimeHarness(() =>
      stage1Response({
        thought: "Acknowledge the reminder.",
        contexts: ["simple"],
        replyText: UNSAVED_REMINDER_REPLY,
        extra: { replyEffectStatus: "non_applied" },
      }),
    );
    h.runtime.registerModel(
      ModelType.TEXT_SMALL,
      async (_runtime, params) =>
        String(params.prompt).startsWith("Review recovered reply grounding")
          ? acceptedRecoveryReview("The reply says nothing was saved.")
          : JSON.stringify({ response: HONEST_REPLY }),
      "deterministic-test",
    );
    const delivered: string[] = [];

    await h.service.handleMessage(
      h.runtime,
      h.makeMessage(
        "remind me tomorrow at 9:45am to call the dentist test office",
      ),
      async (content) => {
        if (content.text) delivered.push(content.text);
        return [];
      },
    );

    expect(delivered).toEqual([HONEST_REPLY]);
  });
});
