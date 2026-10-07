/**
 * Planning failure after Stage 1 declared work must not deliver the draft as
 * the answer. Live 2026-10-07 (step-1791366212767-kjm9fv): the draft "nothing
 * to cancel" shipped after planning failed, while the reminder stayed active
 * and fired 20 minutes later.
 */
import type { IAgentRuntime, Memory, Room, State } from "@elizaos/core";
import {
  asUUID,
  ChannelType,
  type Content,
  ResponseHandlerFieldRegistry,
  TurnControllerRegistry,
  type UUID,
} from "@elizaos/core";
import { createMockRuntime } from "@elizaos/testing";
import { v4 } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS } from "../../runtime/builtin-field-evaluators.ts";
import { DefaultMessageService } from "../message.ts";

const AGENT = "00000000-0000-0000-0000-00000000001a" as UUID;
const ENTITY = "00000000-0000-0000-0000-00000000001b" as UUID;
const ROOM = "00000000-0000-0000-0000-00000000001c" as UUID;
const RUN_ID = "00000000-0000-0000-0000-00000000001d" as UUID;
const RATE_LIMIT_ERROR = new Error(
  "[cli-inference:sdk] subscription rate limit reached: You've hit your session limit",
);
const DRAFT =
  "already handled. i couldn't find that electric reminder, so it's not coming up at 6:02. nothing to cancel.";

async function runTurn(intents: string[]) {
  const responseHandlerFieldRegistry = new ResponseHandlerFieldRegistry();
  for (const evaluator of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
    responseHandlerFieldRegistry.register(evaluator);
  const room = { id: ROOM, source: "discord", type: ChannelType.DM } as Room;
  const state = (): State => ({ values: {}, data: {}, text: "" });
  let stage1Served = false;
  const runtime = createMockRuntime({
    agentId: AGENT,
    character: { name: "Remilio", bio: "test agent" },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      trace: vi.fn(),
    } as unknown as IAgentRuntime["logger"],
    getSetting: vi.fn(() => undefined),
    getService: vi.fn(() => null),
    getModel: vi.fn(() => async () => {
      throw RATE_LIMIT_ERROR;
    }),
    // Stage 1 drafts beside its declared intent; every later call fails.
    useModel: vi.fn(async (modelType: unknown) => {
      if (String(modelType) === "TEXT_EMBEDDING") return [0.1, 0.2, 0.3];
      if (String(modelType) === "RESPONSE_HANDLER" && !stage1Served) {
        stage1Served = true;
        return {
          text: "",
          toolCalls: [
            {
              id: "handle-response-1",
              name: "HANDLE_RESPONSE",
              arguments: {
                shouldRespond: "RESPOND",
                thought: "",
                contexts: ["general"],
                intents,
                candidateActionNames: [],
                replyText: DRAFT,
                replyEffectStatus: "none",
                facts: [],
                relationships: [],
                addressedTo: [],
              },
            },
          ],
        };
      }
      throw RATE_LIMIT_ERROR;
    }),
    composeState: vi.fn(async () => state()),
    runActionsByMode: vi.fn(async () => undefined),
    applyPipelineHooks: vi.fn(async () => undefined),
    emitEvent: vi.fn(async () => undefined),
    reportError: vi.fn(),
    startRun: vi.fn(() => RUN_ID),
    getCurrentRunId: vi.fn(() => RUN_ID),
    endRun: vi.fn(),
    getMemoryById: vi.fn(async () => null),
    getMemoriesByIds: vi.fn(async () => []),
    createMemory: vi.fn(async () => asUUID(v4())),
    updateMemory: vi.fn(async () => true),
    queueEmbeddingGeneration: vi.fn(async () => undefined),
    getParticipantUserState: vi.fn(async () => null),
    getRoom: vi.fn(async () => room),
    getRoomsByIds: vi.fn(async () => [room]),
    getMemories: vi.fn(async () => []),
    isCheckShouldRespondEnabled: vi.fn(() => true),
    turnControllers: new TurnControllerRegistry(),
    responseHandlerFieldRegistry,
    responseHandlerFieldEvaluators: [
      ...BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS,
    ],
    // Promote the turn to planning, as a routed domain request is.
    responseHandlerEvaluators: [
      {
        name: "test-promote-to-planning",
        priority: 100,
        shouldRun: () => true,
        evaluate: () => ({ reply: "On it.", requiresTool: true }),
      },
    ],
  } as never);
  const deliveries: Content[] = [];
  const message: Memory = {
    id: asUUID(v4()),
    entityId: ENTITY,
    agentId: AGENT,
    roomId: ROOM,
    content: {
      text: "pls cancel the electric reminder",
      source: "discord",
      channelType: ChannelType.DM,
    },
    createdAt: Date.now(),
  };
  const result = await new DefaultMessageService().handleMessage(
    runtime,
    message,
    async (content) => {
      deliveries.push(content);
      return [];
    },
  );
  const visible = deliveries
    .map((content) => (typeof content.text === "string" ? content.text : ""))
    .filter((text) => text.trim());
  return { result, visible };
}

describe("planner failure after a draft beside declared work", () => {
  beforeEach(() => {
    vi.stubEnv("ELIZA_TRAJECTORY_RECORDING", "0");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports the stop instead of the unexecuted draft", async () => {
    const { result, visible } = await runTurn([
      "cancel the electric bill reminder",
    ]);
    expect(result.didRespond).toBe(true);
    expect(visible.join("\n")).not.toContain("nothing to cancel");
    expect(visible.join("\n").toLowerCase()).toContain("rate-limit");
  });

  it("still degrades to a complete answer that declared no work", async () => {
    const { visible } = await runTurn([]);
    expect(visible.join("\n")).toContain("nothing to cancel");
  });
});
