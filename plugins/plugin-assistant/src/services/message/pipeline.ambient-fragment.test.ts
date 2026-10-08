/** An unaddressed group chime-in cut off mid-sentence stays unsent. */
import { ChannelType } from "@elizaos/core/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  CUT_OFF_REPLY,
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
} from "../../__tests__/stage1/fixtures.js";

async function runAmbientTurn(replyText: string) {
  const onStage1RespondDecision = vi.fn();
  const result = await runStage1({
    runtime: makeRuntime([stage1Response({ contexts: ["simple"], replyText })]),
    message: makeMessage({
      text: "https://example.test/status/1",
      channelType: ChannelType.GROUP,
    }),
    onStage1RespondDecision,
  });
  return { result, onStage1RespondDecision };
}

describe("unaddressed chime-in cut off mid-sentence", () => {
  it("stays silent, without the respond signal, instead of shipping the fragment", async () => {
    const turn = await runAmbientTurn(CUT_OFF_REPLY);
    expect(turn.result).toMatchObject({ kind: "terminal", action: "IGNORE" });
    expect(turn.onStage1RespondDecision).not.toHaveBeenCalled();
  });

  it("still delivers a finished chime-in", async () => {
    const finished = `${CUT_OFF_REPLY.trim()} the vault.`;
    const turn = await runAmbientTurn(finished);
    expect(turn.result).toMatchObject({
      kind: "direct_reply",
      result: { responseContent: { text: finished } },
    });
    expect(turn.onStage1RespondDecision).toHaveBeenCalledTimes(1);
  });
});
