/** Stage-1 "applied" classifies the reply's own completed-change claim. */
import { describe, expect, it } from "vitest";
import { routeMessageHandlerOutput } from "../../runtime/message-handler";
import { messageHandlerFromFieldResult } from "./stage1-output";

function route(fields: {
  replyText: string;
  intents?: string[];
  requiresTool?: boolean;
}) {
  return messageHandlerFromFieldResult(
    {
      shouldRespond: "RESPOND",
      contexts: ["simple"],
      intents: fields.intents ?? [],
      replyEffectStatus: "applied",
      replyText: fields.replyText,
      ...(fields.requiresTool ? { requiresTool: true } : {}),
      candidateActionNames: [],
      facts: [],
      relationships: [],
      addressedTo: [],
    },
    undefined,
    { actions: [], messageText: "Shipped all of this, here is the diff." },
  ).plan;
}

describe("Stage-1 applied status without a reply", () => {
  it("reads declared intents as pending work", () => {
    const plan = route({
      replyText: "",
      intents: ["review the alpha402 commit 18b9ff2 diff"],
    });
    expect(plan.replyEffectStatus).toBe("pending");
    expect(plan.requiresTool).toBe(true);
    expect(plan.reply).toBe("");
  });

  it("reads requiresTool as pending work", () => {
    expect(
      route({ replyText: " ", requiresTool: true }).replyEffectStatus,
    ).toBe("pending");
  });

  it("sends an empty applied reply with no declared work to the planner", () => {
    const plan = route({ replyText: "" });
    expect(
      routeMessageHandlerOutput(
        { processMessage: "RESPOND", thought: "", plan },
        { messageText: "save this note: buy milk" },
      ).type,
    ).toBe("planning_needed");
    expect(plan.replyEffectStatus).toBe("pending");
  });

  it("keeps applied on a reply that makes the claim", () => {
    expect(
      route({ replyText: "Saved your note.", intents: ["save the note"] })
        .replyEffectStatus,
    ).toBe("applied");
  });
});
