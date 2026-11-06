/** A pre-tool acknowledgement never ships as the whole reply of a simple turn. */
import { describe, expect, it } from "vitest";
import { messageHandlerFromFieldResult } from "../services/message/stage1-output";
import { routeMessageHandlerOutput } from "./message-handler";

const MESSAGE_TEXT = "did I ever tell you my sister's birthday?";

function route(replyText: string) {
  const plan = messageHandlerFromFieldResult(
    {
      shouldRespond: "RESPOND",
      contexts: ["simple"],
      intents: [],
      replyEffectStatus: "none",
      replyText,
      candidateActionNames: [],
      facts: [],
      relationships: [],
      addressedTo: [],
    },
    undefined,
    { actions: [], messageText: MESSAGE_TEXT },
  ).plan;
  return routeMessageHandlerOutput(
    { processMessage: "RESPOND", thought: "", plan },
    { messageText: MESSAGE_TEXT },
  );
}

describe("simple-route acknowledgement guard", () => {
  // Wording the shared acknowledgement rule asks Stage 1 to write.
  it.each([
    "Let me take a look.",
    "I’ll search.",
    "Let me look through your notes.",
    "Let me open Calendar.",
  ])("plans a none-status acknowledgement: %s", (reply) => {
    expect(route(reply)).toMatchObject({
      type: "planning_needed",
      contexts: ["general"],
    });
  });

  it.each(["Got it.", "Her birthday is in June, you told me last spring."])(
    "keeps a terminal reply direct: %s",
    (reply) => {
      expect(route(reply)).toMatchObject({ type: "final_reply", reply });
    },
  );
});
