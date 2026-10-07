/** Pins the character's chat directions onto the model-phrased failure reply prompt. */

import type { IAgentRuntime, Memory, State, UUID } from "@elizaos/core";
import { buildFailureReplyPrompt, ElizaError } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { MessageFailures } from "./failures.ts";

const message = {
  roomId: "00000000-0000-0000-0000-000000000001",
  content: { text: "push the theo call to 11" },
} as Memory;
const state = {
  text: "",
  values: { recentMessages: "user: push the theo call to 11" },
  data: {},
} as State;
const routingConflict = new ElizaError(
  "Stage-1 decision still conflicts with pending work after repair; retry with a consistent routing decision",
  { code: "STAGE1_ROUTING_CONFLICT" },
);

function runtimeFor(character: Record<string, unknown>) {
  const prompts: string[] = [];
  const runtime = {
    agentId: "00000000-0000-0000-0000-000000000002",
    character,
    getModel: () => async () => "",
    useModel: async (_type: string, params: { prompt: string }) => {
      prompts.push(params.prompt);
      return "something broke before i could answer. try again in a sec.";
    },
    logger: { warn: () => undefined },
  } as unknown as IAgentRuntime;
  return { runtime, prompts };
}

async function failureReply(character: Record<string, unknown>) {
  const { runtime, prompts } = runtimeFor(character);
  const result = await new MessageFailures().buildStructuredFailureReply(
    runtime,
    message,
    state,
    "00000000-0000-0000-0000-000000000003" as UUID,
    "running the native tool message runtime",
    "transient",
    routingConflict,
  );
  return { prompts, text: result.responseContent?.text };
}

describe("failure reply voice", () => {
  it("phrases the failure with the character's chat directions", async () => {
    const { prompts, text } = await failureReply({
      name: "remilio nubilio",
      style: {
        all: ["all lowercase, even at the start of a sentence."],
        chat: ["keep replies short."],
      },
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toBe(
      [
        "# Message Directions for remilio nubilio\nall lowercase, even at the start of a sentence.\nkeep replies short.",
        buildFailureReplyPrompt(
          String(state.values.recentMessages),
          "transient",
        ),
      ].join("\n\n"),
    );
    expect(text).toBe(
      "something broke before i could answer. try again in a sec.",
    );
  });

  it("leaves the prompt unchanged for a character with no chat style", async () => {
    const { prompts } = await failureReply({ name: "Eliza" });
    expect(prompts).toEqual([
      buildFailureReplyPrompt(String(state.values.recentMessages), "transient"),
    ]);
  });
});
