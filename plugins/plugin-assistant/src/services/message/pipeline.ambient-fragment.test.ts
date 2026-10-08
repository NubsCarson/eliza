/**
 * An unaddressed group chime-in cut off mid-sentence stays unsent. Live
 * 2026-10-07 (step-1791366273010-zw1gd6) a reply to a link drop nobody
 * addressed to the agent shipped ending "...deploy that cash into ".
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

const AGENT = "00000000-0000-0000-0000-00000000002a" as UUID;
const ENTITY = "00000000-0000-0000-0000-00000000002b" as UUID;
const ROOM = "00000000-0000-0000-0000-00000000002c" as UUID;
const RUN_ID = "00000000-0000-0000-0000-00000000002d" as UUID;
const CUT_OFF =
  "non-custodial lending on top of the fly economy is the natural next step. you've got a token, a compute network, and now people can deploy that cash into ";

async function runAmbientTurn(replyText: string) {
  const responseHandlerFieldRegistry = new ResponseHandlerFieldRegistry();
  for (const evaluator of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
    responseHandlerFieldRegistry.register(evaluator);
  const room = { id: ROOM, source: "discord", type: ChannelType.GROUP } as Room;
  const state = (): State => ({ values: {}, data: {}, text: "" });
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
    getModel: vi.fn(() => async () => ""),
    useModel: vi.fn(async (modelType: unknown) => {
      if (String(modelType) === "TEXT_EMBEDDING") return [0.1, 0.2, 0.3];
      return {
        text: "",
        toolCalls: [
          {
            id: "handle-response-1",
            name: "HANDLE_RESPONSE",
            arguments: {
              shouldRespond: "RESPOND",
              thought: "",
              contexts: ["simple"],
              intents: [],
              candidateActionNames: [],
              replyText,
              replyEffectStatus: "non_applied",
              facts: [],
              relationships: [],
              addressedTo: [],
            },
          },
        ],
      };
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
  } as never);
  const deliveries: Content[] = [];
  const message: Memory = {
    id: asUUID(v4()),
    entityId: ENTITY,
    agentId: AGENT,
    roomId: ROOM,
    content: {
      text: "https://x.com/fly/status/1 Lending is now officially live",
      source: "discord",
      channelType: ChannelType.GROUP,
    },
    createdAt: Date.now(),
  };
  const onResponseDecision = vi.fn();
  await new DefaultMessageService().handleMessage(
    runtime,
    message,
    async (content) => {
      deliveries.push(content);
      return [];
    },
    { onResponseDecision },
  );
  return {
    delivered: deliveries
      .map((content) => (typeof content.text === "string" ? content.text : ""))
      .filter((text) => text.trim()),
    onResponseDecision,
  };
}

describe("unaddressed chime-in cut off mid-sentence", () => {
  beforeEach(() => {
    vi.stubEnv("ELIZA_TRAJECTORY_RECORDING", "0");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stays silent, without the respond signal, instead of shipping the fragment", async () => {
    const turn = await runAmbientTurn(CUT_OFF);
    expect(turn.delivered).toEqual([]);
    expect(turn.onResponseDecision).not.toHaveBeenCalled();
  });

  it("still delivers a finished chime-in", async () => {
    const finished = `${CUT_OFF.trim()} the vault.`;
    const turn = await runAmbientTurn(finished);
    expect(turn.delivered).toEqual([finished]);
    expect(turn.onResponseDecision).toHaveBeenCalledTimes(1);
  });
});
