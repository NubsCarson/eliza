/** Stage-1 "applied" classifies the reply's own completed-change claim. */
import {
  type ContextEvent,
  completionContextSources,
  createContextObject,
  type IAgentRuntime,
  type Memory,
  type State,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { routeMessageHandlerOutput } from "../../runtime/message-handler";
import { appendPriorDialogueEvents } from "./dialogue-context";
import {
  createSourceReplySnapshot,
  resolveSourceReply,
  type SourceReplyRendering,
} from "./source-reply";
import { messageHandlerFromFieldResult } from "./stage1-output";

function route(fields: {
  replyText: string;
  intents?: string[];
  sourceReplyRendering?: SourceReplyRendering;
}) {
  return messageHandlerFromFieldResult(
    {
      shouldRespond: "RESPOND",
      contexts: ["simple"],
      intents: fields.intents ?? [],
      replyEffectStatus: "applied",
      replyText: fields.replyText,
      candidateActionNames: [],
      facts: [],
      relationships: [],
      addressedTo: [],
    },
    undefined,
    {
      actions: [],
      messageText: "Shipped all of this, here is the diff.",
      sourceReplyRendering: fields.sourceReplyRendering,
    },
  ).plan;
}

/** An authentic rendering that quotes one earlier original, as built in source-reply-references.test.ts. */
function quotedRendering(): SourceReplyRendering {
  const runtime = {
    agentId: "agent",
    character: { name: "Eliza" },
  } as IAgentRuntime;
  const original = {
    id: "original",
    roomId: "room",
    agentId: "agent",
    entityId: "user",
    createdAt: 1,
    content: { text: "Shipped the fix.", senderName: "Nubs" },
  } as Memory;
  const message = {
    id: "question",
    roomId: "room",
    entityId: "user",
    content: { text: "Quote my original." },
  } as Memory;
  const events: ContextEvent[] = [];
  appendPriorDialogueEvents(
    events,
    runtime,
    {
      data: {
        providers: {
          RECENT_MESSAGES: { data: { recentMessages: [original] } },
        },
      },
    } as State,
    message,
    { includeOwnReplies: true },
  );
  const context = createContextObject({
    id: "turn",
    metadata: { roomId: "room", messageId: message.id },
    events,
  });
  const snapshot = createSourceReplySnapshot(
    context,
    { scope: { agentId: "agent", roomId: "room" } },
    [original],
  );
  if (!snapshot) throw Error("snapshot");
  let rendering: SourceReplyRendering | undefined;
  resolveSourceReply(
    context,
    snapshot,
    {
      replyText: [{ kind: "source", value: "h1" }],
      completionContext: {
        mode: "relevant_prior_dialogue",
        complete: true,
        sourceSetId: completionContextSources(context).sourceSetId,
        relevantSourceIds: ["h1"],
        constraintSourceIds: [],
        referentSourceIds: [],
        pendingIntentSourceIds: [],
      },
    },
    (value) => {
      rendering = value;
    },
  );
  if (!rendering) throw Error("rendering");
  return rendering;
}

describe("an empty reply cannot carry applied", () => {
  it.each(["", " "])("reads %j as pending", (replyText) => {
    expect(route({ replyText }).replyEffectStatus).toBe("pending");
  });

  it("pending declared work still requires a tool", () => {
    const plan = route({
      replyText: "",
      intents: ["review the alpha402 commit 18b9ff2 diff"],
    });
    expect(plan.replyEffectStatus).toBe("pending");
    expect(plan.requiresTool).toBe(true);
    expect(plan.reply).toBe("");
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

  it("keeps applied on a source-backed reply", () => {
    expect(
      route({ replyText: "", sourceReplyRendering: quotedRendering() })
        .replyEffectStatus,
    ).toBe("applied");
  });
});
