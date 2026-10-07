/**
 * Ingress latency contracts on the real message pipeline (AgentRuntime +
 * SQLite; only the model surface is a deterministic registered handler).
 * The pre-Stage-1 reply-recovery view is captured only when a delivery needs
 * it, and connector turns expose the ingress work that used to sit outside
 * every timing span.
 */

import type { InferenceTurnSummary, Memory } from "@elizaos/core";
import {
  AgentRuntime,
  asUUID,
  ChannelType,
  createCharacter,
  EventType,
  ModelType,
} from "@elizaos/core";
import { SQLiteDatabaseAdapter } from "@elizaos/testing/runtime";
import { v4 } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantPlugin } from "../index.ts";
import { DefaultMessageService } from "./message.ts";

const probe = vi.hoisted(() => ({
  order: [] as string[],
  captured: [] as string[],
}));

vi.mock("./message/egress-policy.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./message/egress-policy.ts")>();
  return {
    ...actual,
    captureMessageReplyRecovery: vi.fn(
      (...args: Parameters<typeof actual.captureMessageReplyRecovery>) => {
        probe.order.push("capture");
        const recovery = actual.captureMessageReplyRecovery(...args);
        probe.captured.push(recovery.context);
        return recovery;
      },
    ),
  };
});

const runtimes: AgentRuntime[] = [];

afterEach(async () => {
  probe.order.length = 0;
  probe.captured.length = 0;
  await Promise.all(
    runtimes.splice(0).map(async (runtime) => {
      await runtime.stop();
      await runtime.close();
    }),
  );
});

function stage1DirectReply(replyText: string) {
  return {
    text: "",
    toolCalls: [
      {
        id: "handle-response-1",
        name: "HANDLE_RESPONSE",
        arguments: {
          shouldRespond: "RESPOND",
          thought: "Direct answer.",
          contexts: ["simple"],
          intents: [],
          candidateActionNames: [],
          replyText,
          facts: [],
          relationships: [],
          addressedTo: [],
        },
      },
    ],
    finishReason: "tool_calls",
  };
}

async function createHarness(source: string, stage1: () => Promise<unknown>) {
  const runtime = new AgentRuntime({
    plugins: [createAssistantPlugin()],
    character: createCharacter({ name: `Ingress${v4().slice(0, 8)}` }),
    logLevel: "fatal",
    enableAutonomy: false,
  });
  runtime.registerDatabaseAdapter(
    SQLiteDatabaseAdapter.create(":memory:", runtime.agentId),
  );
  runtimes.push(runtime);
  await runtime.initialize();
  runtime.registerModel(
    ModelType.RESPONSE_HANDLER,
    async () => {
      probe.order.push("stage1");
      return stage1();
    },
    "deterministic-test",
  );
  const roomId = asUUID(v4());
  const entityId = asUUID(v4());
  await runtime.ensureConnection({
    entityId,
    roomId,
    worldId: asUUID(v4()),
    userName: "tester",
    name: "tester",
    source,
    type: ChannelType.DM,
  });
  await runtime.createMemory(
    {
      id: asUUID(v4()),
      entityId,
      agentId: runtime.agentId,
      roomId,
      content: {
        text: "the picnic moved to the north lawn",
        source,
        channelType: ChannelType.DM,
      },
      createdAt: Date.now() - 60_000,
    },
    "messages",
  );
  const service = new DefaultMessageService();
  runtime.messageService = service;
  const makeMessage = (): Memory => ({
    id: asUUID(v4()),
    entityId,
    agentId: runtime.agentId,
    roomId,
    content: {
      text: "where is the picnic now?",
      source,
      channelType: ChannelType.DM,
    },
    createdAt: Date.now(),
  });
  return { runtime, service, makeMessage };
}

describe("message ingress latency", () => {
  it("never captures the pre-Stage-1 recovery for a reply that needs no regrounding", async () => {
    const h = await createHarness("test", async () =>
      stage1DirectReply("on the north lawn."),
    );
    const delivered: string[] = [];
    let summary: InferenceTurnSummary | undefined;
    const result = await h.service.handleMessage(
      h.runtime,
      h.makeMessage(),
      async (content) => {
        if (content.text) delivered.push(content.text);
        return [];
      },
      { onInferenceTimingSummary: (closed) => (summary = closed) },
    );
    expect(result.didRespond).toBe(true);
    expect(delivered).toEqual(["on the north lawn."]);
    expect(probe.order).toEqual(["stage1"]);
    const names = summary?.spans.map(({ name }) => name) ?? [];
    expect(names).toContain("message:ingress:compose");
    expect(names).not.toContain("message:delivery:reply-recovery");
  });

  it("captures the complete pre-Stage-1 view once when a failure reply must be regrounded", async () => {
    const h = await createHarness("test", async () => {
      throw new Error("upstream exploded");
    });
    // The failure-reply model claims an unreceipted effect, so delivery must
    // reground it from the turn's recovery before Stage 1 published one.
    h.runtime.registerModel(
      ModelType.TEXT_LARGE,
      async () => "All right, I have scheduled the check-in.",
      "deterministic-test",
    );
    let summary: InferenceTurnSummary | undefined;
    // This fixture keeps claiming the effect, so regrounding cannot settle;
    // only when and from what the recovery is captured matters here.
    await h.service
      .handleMessage(h.runtime, h.makeMessage(), async () => [], {
        onInferenceTimingSummary: (closed) => (summary = closed),
      })
      .catch(() => undefined);
    expect(probe.order.filter((step) => step === "capture")).toHaveLength(1);
    expect(probe.order.indexOf("capture")).toBeGreaterThan(
      probe.order.indexOf("stage1"),
    );
    expect(probe.captured[0]).toContain("the picnic moved to the north lawn");
    expect(probe.captured[0]).toContain("where is the picnic now?");
    expect(summary?.spans.map(({ name }) => name)).toContain(
      "message:delivery:reply-recovery",
    );
  });

  it("times connector pre-run work and the rewritten-message write on an owned timer", async () => {
    const h = await createHarness("discord", async () =>
      stage1DirectReply("on the north lawn."),
    );
    h.runtime.registerEvent(EventType.MESSAGE_RECEIVED, async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    let summary: InferenceTurnSummary | undefined;
    await h.service.handleMessage(h.runtime, h.makeMessage(), async () => [], {
      onInferenceTimingSummary: (closed) => (summary = closed),
    });
    const spans = summary?.spans ?? [];
    const preRun = spans.find(
      ({ name }) => name === "message:lifecycle:pre-run",
    );
    expect(preRun?.startMs).toBeLessThan(0);
    expect(preRun?.durationMs).toBeGreaterThanOrEqual(40);
    expect(preRun?.meta?.receivedEventMs).toBeGreaterThanOrEqual(40);
    expect(spans.map(({ name }) => name)).toContain(
      "message:ingress:rewrite-persistence",
    );
  });
});
