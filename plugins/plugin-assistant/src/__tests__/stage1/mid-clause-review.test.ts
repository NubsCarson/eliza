/** An addressed simple answer cut off mid-sentence gets the one Stage-1 review. */
import { ChannelType, ModelType } from "@elizaos/core/protocol";
import { describe, expect, it } from "vitest";
import {
  CUT_OFF_REPLY,
  makeMessage,
  makeRuntime,
  runStage1,
  stage1Response,
  useModelCalls,
} from "./fixtures.js";

const complete = `${CUT_OFF_REPLY.trim()} the vault.`;

function addressed() {
  return makeMessage({
    text: "What does the release pipeline do?",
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
      stage1Response({ contexts: ["simple"], replyText: CUT_OFF_REPLY }),
      stage1Response({ contexts: ["simple"], replyText: complete }),
    ]);
    const result = await runStage1({ runtime, message: addressed() });
    expect(result.kind).toBe("direct_reply");
    if (result.kind === "direct_reply")
      expect(result.result.responseContent?.text).toBe(complete);
    expect(useModelCalls(runtime).map(([type]) => type)).toEqual([
      ModelType.RESPONSE_HANDLER,
      ModelType.RESPONSE_HANDLER,
    ]);
  });

  it("spends only the one review when the retry is cut off too", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: CUT_OFF_REPLY }),
      stage1Response({ contexts: ["simple"], replyText: CUT_OFF_REPLY }),
    ]);
    await runStage1({ runtime, message: addressed() });
    expect(useModelCalls(runtime)).toHaveLength(2);
  });

  it("does not review an unaddressed fragment", async () => {
    const runtime = makeRuntime([
      stage1Response({ contexts: ["simple"], replyText: CUT_OFF_REPLY }),
    ]);
    await runStage1({
      runtime,
      message: makeMessage({
        text: "https://example.test/status/1",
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
