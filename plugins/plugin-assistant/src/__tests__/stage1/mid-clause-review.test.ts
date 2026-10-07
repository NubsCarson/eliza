/** An addressed simple answer cut off mid-sentence gets the one Stage-1 review. */
import { ChannelType, ModelType } from "@elizaos/core/protocol";
import { describe, expect, it } from "vitest";
import {
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "./fixtures.js";

// Live 2026-10-07 (step-1791366273010-zw1gd6, Eliza Research): Stage 1
// returned a simple answer that stopped mid-sentence and it shipped as is.
const cutOff =
  "non-custodial lending on top of the fly economy is the natural next step. you've got a token, a compute network, and now people can deploy that cash into ";
const complete =
  "non-custodial lending on top of the fly economy is the natural next step. you've got a token, a compute network, and now a place to park the cash.";

function addressed() {
  return makeMessage({
    text: "what do u think of the fly lending launch",
    channelType: ChannelType.GROUP,
    mentionContext: {
      isMention: true,
      isReply: false,
      isThread: false,
      mentionType: "platform_mention",
    },
  });
}

describe("Stage 1 mid-clause review", () => {
  it("re-asks an addressed simple answer cut off mid-sentence once", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: cutOff }),
      stage1Response({ contexts: ["simple"], replyText: complete }),
    ]);
    const result = await runStage1({ runtime, message: addressed() });
    expect(result.kind).toBe("direct_reply");
    if (result.kind === "direct_reply")
      expect(result.result.responseContent?.text).toBe(complete);
    const calls = useModelCalls(runtime);
    expect(calls.map(([type]) => type)).toEqual([
      ModelType.RESPONSE_HANDLER,
      ModelType.RESPONSE_HANDLER,
    ]);
    const repairInput = calls[1]?.[1] as {
      messages: Array<{ content: string }>;
    };
    const repair = repairInput.messages.at(-1)?.content;
    expect(repair).toContain("response_contract_repair:");
    expect(repair).toContain("stops mid-sentence");
  });

  it("spends only the one review when the retry is cut off too", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: cutOff }),
      stage1Response({ contexts: ["simple"], replyText: cutOff }),
    ]);
    await runStage1({ runtime, message: addressed() });
    expect(useModelCalls(runtime)).toHaveLength(2);
  });

  it("leaves an unaddressed fragment to the send-boundary silence", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: cutOff }),
    ]);
    await runStage1({
      runtime,
      message: makeMessage({
        text: "https://x.com/flydotai/status/2107736409213989050",
        channelType: ChannelType.GROUP,
      }),
    });
    expect(useModelCalls(runtime)).toHaveLength(1);
  });

  it("does not review a complete addressed answer", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: complete }),
    ]);
    await runStage1({ runtime, message: addressed() });
    expect(useModelCalls(runtime)).toHaveLength(1);
  });
});
