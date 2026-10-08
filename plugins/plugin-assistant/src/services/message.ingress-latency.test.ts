/**
 * Ingress latency contracts on the real message pipeline (AgentRuntime +
 * SQLite; only the model surface is a deterministic registered handler).
 * The pre-Stage-1 reply-recovery view is captured only when a delivery needs
 * it.
 */

import type { InferenceTurnSummary } from "@elizaos/core";
import { EventType, ModelType } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { stage1Response } from "../__tests__/stage1/fixtures.js";
import { createRealRuntimeHarness } from "./__tests__/real-runtime-harness.ts";

const EARLIER = "the picnic moved to the north lawn";
const QUESTION = "where is the picnic now?";
const directReply = () =>
  stage1Response({
    replyText: "on the north lawn.",
    thought: "Direct answer.",
    contexts: ["simple"],
  });

async function createHarness(stage1: () => object, source?: string) {
  const h = await createRealRuntimeHarness(stage1, source);
  await h.runtime.createMemory(
    { ...h.makeMessage(EARLIER), createdAt: Date.now() - 60_000 },
    "messages",
  );
  return h;
}

describe("message ingress latency", () => {
  it("never captures the pre-Stage-1 recovery for a reply that needs no regrounding", async () => {
    const h = await createHarness(directReply);
    const delivered: string[] = [];
    let summary: InferenceTurnSummary | undefined;
    const result = await h.service.handleMessage(
      h.runtime,
      h.makeMessage(QUESTION),
      async (content) => {
        if (content.text) delivered.push(content.text);
        return [];
      },
      { onInferenceTimingSummary: (closed) => (summary = closed) },
    );
    expect(result.didRespond).toBe(true);
    expect(delivered).toEqual(["on the north lawn."]);
    const names = summary?.spans.map(({ name }) => name) ?? [];
    expect(names).toContain("message:ingress:compose");
    expect(names).not.toContain("message:delivery:reply-recovery");
  });

  it("captures the complete pre-Stage-1 view once when a failure reply must be regrounded", async () => {
    const h = await createHarness(() => {
      throw new Error("upstream exploded");
    });
    // The failure-reply model claims an unreceipted effect, so delivery must
    // reground it from the turn's recovery before Stage 1 published one.
    const prompts: string[] = [];
    h.runtime.registerModel(
      ModelType.TEXT_LARGE,
      async (_runtime, params) => {
        prompts.push(String(params.prompt));
        return "All right, I have scheduled the check-in.";
      },
      "deterministic-test",
    );
    let summary: InferenceTurnSummary | undefined;
    // This fixture keeps claiming the effect, so regrounding cannot settle;
    // only when and from what the recovery is captured matters here.
    await expect(
      h.service.handleMessage(
        h.runtime,
        h.makeMessage(QUESTION),
        async () => [],
        { onInferenceTimingSummary: (closed) => (summary = closed) },
      ),
    ).rejects.toMatchObject({ code: "REPLY_GROUNDING_FAILED" });
    const names = summary?.spans.map(({ name }) => name) ?? [];
    expect(
      names.filter((name) => name === "message:delivery:reply-recovery"),
    ).toHaveLength(1);
    expect(names.indexOf("message:delivery:reply-recovery")).toBeGreaterThan(
      names.indexOf("model:RESPONSE_HANDLER"),
    );
    // After the failure reply's own prompt, the regrounding prompt carries
    // the captured view.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(EARLIER);
    expect(prompts[1]).toContain(QUESTION);
  });

  it("times connector pre-run work and the rewritten-message write on an owned timer", async () => {
    const h = await createHarness(directReply, "discord");
    h.runtime.registerEvent(EventType.MESSAGE_RECEIVED, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    let summary: InferenceTurnSummary | undefined;
    await h.service.handleMessage(
      h.runtime,
      h.makeMessage(QUESTION),
      async () => [],
      { onInferenceTimingSummary: (closed) => (summary = closed) },
    );
    const spans = summary?.spans ?? [];
    const preRun = spans.find(
      ({ name }) => name === "message:lifecycle:pre-run",
    );
    expect(preRun?.startMs).toBeLessThan(0);
    expect(preRun?.durationMs).toBeGreaterThan(0);
    expect(preRun?.meta?.receivedEventMs).toBeGreaterThan(0);
    expect(spans.map(({ name }) => name)).toContain(
      "message:ingress:rewrite-persistence",
    );
  });
});
