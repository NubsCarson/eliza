/** The message pipeline's planner evaluator receives the loop's failure authority. */
import {
  type ActionResult,
  ChannelType,
  type GenerateTextParams,
  type IAgentRuntime,
  type Memory,
  ModelType,
  ResponseHandlerFieldRegistry,
  type State,
  type UUID,
} from "@elizaos/core";
import { expect, it, vi } from "vitest";
import { BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS } from "../../runtime/builtin-field-evaluators.ts";
import { FAILED_TOOL_FALLBACK_MESSAGE } from "../../runtime/planner-loop.ts";
import { runV5MessageRuntimeStage1 } from "./pipeline.ts";

const id = (n: string) =>
  `00000000-0000-4000-8000-${n.padStart(12, "0")}` as UUID;

/** One failed WRITE_RECORD call, then one evaluator verdict. */
async function runFailedWrite(args: {
  result: ActionResult;
  evaluatorMessage: string;
}) {
  const state: State = { values: {}, data: {}, text: "" };
  const message: Memory = {
    id: id("1"),
    entityId: id("2"),
    agentId: id("3"),
    roomId: id("4"),
    content: {
      text: "Rename the fixture record to amber.",
      source: "test",
      channelType: ChannelType.DM,
    },
  };
  const fields = new ResponseHandlerFieldRegistry();
  for (const field of BUILTIN_RESPONSE_HANDLER_FIELD_EVALUATORS)
    fields.register(field);
  const write = vi.fn(async () => args.result);
  const calls: string[] = [];
  const evaluatorPrompts: string[] = [];
  let handlerCalls = 0;
  const runtime = {
    agentId: message.agentId,
    character: { name: "Test Agent", bio: "Test assistant." },
    actions: [
      {
        name: "WRITE_RECORD",
        description: "Rename the fixture record",
        contexts: ["general"],
        validate: async () => true,
        parameters: [],
        handler: write,
      },
    ],
    providers: [],
    getService: vi.fn(() => null),
    getRoom: vi.fn(async () => ({
      id: message.roomId,
      worldId: id("6"),
      type: ChannelType.DM,
    })),
    getWorld: vi.fn(async () => ({
      id: id("6"),
      agentId: message.agentId,
      metadata: {
        roles: { [message.entityId]: "OWNER" },
        roleSources: { [message.entityId]: "manual" },
      },
    })),
    getSetting: vi.fn(() => null),
    getModelRegistrations: vi.fn(() => []),
    composeState: vi.fn(async () => structuredClone(state)),
    runActionsByMode: vi.fn(async () => undefined),
    emitEvent: vi.fn(async () => undefined),
    reportError: vi.fn(),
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
    useModel: vi.fn(async (type: string, request: GenerateTextParams) => {
      calls.push(type);
      if (type === ModelType.RESPONSE_HANDLER && handlerCalls++ === 0) {
        return {
          text: "",
          toolCalls: [
            {
              id: "handler",
              name: "HANDLE_RESPONSE",
              arguments: {
                shouldRespond: "RESPOND",
                contexts: ["general"],
                intents: ["Rename the fixture record to amber"],
                candidateActionNames: ["WRITE_RECORD"],
                contextRequests: [],
                replyText: "",
                replyEffectStatus: "pending",
                facts: [],
                relationships: [],
                topics: [],
                addressedTo: [],
                emotion: "none",
              },
            },
          ],
        };
      }
      if (type === ModelType.ACTION_PLANNER) {
        // A later planner call would be a forced synthesis or a retry round.
        expect(write).not.toHaveBeenCalled();
        return {
          text: "",
          toolCalls: [
            {
              id: "write",
              name: "WRITE_RECORD",
              arguments: { eliza_turn_scope: "final" },
            },
          ],
        };
      }
      expect(type).toBe(ModelType.RESPONSE_HANDLER);
      expect(write).toHaveBeenCalledTimes(1);
      evaluatorPrompts.push(JSON.stringify(request.messages));
      // The model ignores the failure rule; the runtime flips the verdict.
      return JSON.stringify({
        thought: "",
        success: true,
        decision: "FINISH",
        messageToUser: args.evaluatorMessage,
        replyEffectStatus: "none",
      });
    }),
  } as unknown as IAgentRuntime;
  const result = await runV5MessageRuntimeStage1({
    runtime,
    state,
    message,
    responseId: id("5"),
  });
  if (result.kind !== "planned_reply") throw new Error("expected a reply");
  return { result: result.result, calls, evaluatorPrompts };
}

// Live 2026-10-07 (step-1791343259518-rcbqik): every production evaluator
// prompt said hasUnresolvedToolFailure=false. After a failed step the
// evaluator's FINISH success=true lost its own report to the generic
// failed-step sentence, which then forced a 19K-token synthesis call.
it("tells the planner evaluator about an unresolved failure and keeps its report without a synthesis call", async () => {
  const report =
    "I couldn't rename it: the fixture record is locked, so nothing changed.";
  const { result, calls, evaluatorPrompts } = await runFailedWrite({
    result: {
      success: false,
      error: "RECORD_LOCKED",
      text: "WRITE_RECORD rejected the rename because the record holds a lock.",
      data: { actionName: "WRITE_RECORD" },
    },
    evaluatorMessage: report,
  });
  expect(evaluatorPrompts).toHaveLength(1);
  expect(evaluatorPrompts[0]).toContain("hasUnresolvedToolFailure: true");
  expect(calls).toEqual([
    ModelType.RESPONSE_HANDLER,
    ModelType.ACTION_PLANNER,
    ModelType.RESPONSE_HANDLER,
  ]);
  expect(result?.responseContent?.text).toBe(report);
  expect(result?.responseContent?.text).not.toBe(FAILED_TOOL_FALLBACK_MESSAGE);
  expect(result).toMatchObject({ requestFulfilled: false });
});

// With the failure authority wired, an evaluator approving a failed tool's own
// verified text (empty messageToUser) now ends success=false. That answer is
// already user-visible, so it must not buy a silent-finish retry round.
it("ships a failed tool's verified text without a silent-finish retry", async () => {
  const toolText = "That record is locked, so I couldn't rename it.";
  const { result, calls, evaluatorPrompts } = await runFailedWrite({
    result: {
      success: false,
      error: "RECORD_LOCKED",
      text: toolText,
      userFacingText: toolText,
      verifiedUserFacing: true,
      data: { actionName: "WRITE_RECORD" },
    },
    evaluatorMessage: "",
  });
  expect(evaluatorPrompts[0]).toContain("hasUnresolvedToolFailure: true");
  expect(calls).toEqual([
    ModelType.RESPONSE_HANDLER,
    ModelType.ACTION_PLANNER,
    ModelType.RESPONSE_HANDLER,
  ]);
  expect(result?.responseContent?.text).toBe(toolText);
  expect(result).toMatchObject({ requestFulfilled: false });
});
