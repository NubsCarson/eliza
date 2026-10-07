/**
 * The host respond-decision signal on the real message pipeline (AgentRuntime +
 * SQLite; only the model surface is a deterministic registered handler). It
 * fires once when Stage 1 commits to a response, before delivery, never for an
 * ignored turn, and a failing host callback cannot fail the turn.
 */

import type { Memory } from "@elizaos/core";
import {
  AgentRuntime,
  asUUID,
  ChannelType,
  createCharacter,
  ModelType,
} from "@elizaos/core";
import { SQLiteDatabaseAdapter } from "@elizaos/testing/runtime";
import { v4 } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantPlugin } from "../index.ts";
import { DefaultMessageService } from "./message.ts";

const runtimes: AgentRuntime[] = [];

afterEach(async () => {
  await Promise.all(
    runtimes.splice(0).map(async (runtime) => {
      await runtime.stop();
      await runtime.close();
    }),
  );
});

function stage1(shouldRespond: "RESPOND" | "IGNORE", replyText: string) {
  return {
    text: "",
    toolCalls: [
      {
        id: "handle-response-1",
        name: "HANDLE_RESPONSE",
        arguments: {
          shouldRespond,
          thought: "Decide.",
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

async function createHarness(stage1Result: () => unknown) {
  const runtime = new AgentRuntime({
    plugins: [createAssistantPlugin()],
    character: createCharacter({ name: `Decision${v4().slice(0, 8)}` }),
    logLevel: "fatal",
    enableAutonomy: false,
  });
  runtime.registerDatabaseAdapter(
    SQLiteDatabaseAdapter.create(":memory:", runtime.agentId),
  );
  runtimes.push(runtime);
  await runtime.initialize();
  const model = vi.fn(async () => stage1Result());
  runtime.registerModel(
    ModelType.RESPONSE_HANDLER,
    model,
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
    source: "test",
    type: ChannelType.DM,
  });
  const service = new DefaultMessageService();
  runtime.messageService = service;
  const message: Memory = {
    id: asUUID(v4()),
    entityId,
    agentId: runtime.agentId,
    roomId,
    content: {
      text: "where is the picnic now?",
      source: "test",
      channelType: ChannelType.DM,
    },
    createdAt: Date.now(),
  };
  return { runtime, service, message, model };
}

describe("message respond-decision signal", () => {
  it("fires once when Stage 1 commits to a response, before the reply is delivered", async () => {
    const h = await createHarness(() =>
      stage1("RESPOND", "on the north lawn."),
    );
    const order: string[] = [];
    const result = await h.service.handleMessage(
      h.runtime,
      h.message,
      async (content) => {
        if (content.text) order.push(`deliver:${content.text}`);
        return [];
      },
      { onResponseDecision: () => order.push("decision") },
    );
    expect(result.didRespond).toBe(true);
    expect(order).toEqual(["decision", "deliver:on the north lawn."]);
  });

  it("never fires for a turn Stage 1 ignores", async () => {
    const h = await createHarness(() => stage1("IGNORE", ""));
    const onResponseDecision = vi.fn();
    const delivered: string[] = [];
    const result = await h.service.handleMessage(
      h.runtime,
      h.message,
      async (content) => {
        if (content.text) delivered.push(content.text);
        return [];
      },
      { onResponseDecision },
    );
    expect(h.model).toHaveBeenCalled();
    expect(result.didRespond).toBe(false);
    expect(delivered).toEqual([]);
    expect(onResponseDecision).not.toHaveBeenCalled();
  });

  it("delivers the reply when the host callback throws, reporting the failure", async () => {
    const h = await createHarness(() =>
      stage1("RESPOND", "on the north lawn."),
    );
    const reportError = vi.spyOn(h.runtime, "reportError");
    const delivered: string[] = [];
    const result = await h.service.handleMessage(
      h.runtime,
      h.message,
      async (content) => {
        if (content.text) delivered.push(content.text);
        return [];
      },
      {
        onResponseDecision: () => {
          throw new Error("typing endpoint unavailable");
        },
      },
    );
    expect(result.didRespond).toBe(true);
    expect(delivered).toEqual(["on the north lawn."]);
    expect(reportError).toHaveBeenCalledWith(
      "MessageService.responseDecision",
      expect.objectContaining({ message: "typing endpoint unavailable" }),
      expect.objectContaining({ diagnosticOnly: true }),
    );
  });
});
