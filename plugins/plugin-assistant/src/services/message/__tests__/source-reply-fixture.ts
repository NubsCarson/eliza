/** A turn whose authentic source-backed reply quotes one earlier original. */
import {
  type ContextEvent,
  completionContextSources,
  createContextObject,
  type IAgentRuntime,
  type Memory,
  type State,
} from "@elizaos/core";
import { appendPriorDialogueEvents } from "../dialogue-context";
import type { HistoryDiscovery } from "../history-discovery";
import { createV5ReplyStrategyResult } from "../reply-policy";
import {
  createSourceReplySnapshot,
  resolveSourceReply,
  type SourceReplyRendering,
} from "../source-reply";
import type { SourceReplyReferences } from "../source-reply-references";

export function sourceReplyFixture(
  originalAttachments?: Memory["content"]["attachments"],
) {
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
    content: {
      text: "The bag is orange.\nKeep  two spaces.",
      senderName: "Nubs",
      attachments: originalAttachments,
    },
  } as Memory;
  const message = {
    id: "question",
    roomId: "room",
    entityId: "user",
    content: { text: "Quote my original." },
  } as Memory;
  function contextFor(memories: Memory[]) {
    const events: ContextEvent[] = [];
    appendPriorDialogueEvents(
      events,
      runtime,
      {
        data: {
          providers: {
            RECENT_MESSAGES: { data: { recentMessages: memories } },
          },
        },
      } as State,
      message,
      { includeOwnReplies: true },
    );
    return createContextObject({
      id: "turn",
      metadata: { roomId: "room", messageId: message.id },
      events,
    });
  }
  const context = contextFor([original]);
  const projection: HistoryDiscovery = {
    sourceSetId: completionContextSources(context).sourceSetId,
    scope: { agentId: "agent", roomId: "room" },
    visibleEventIds: new Set(),
    loadedSourceIds: new Set(["h1"]),
  };
  const snapshot = createSourceReplySnapshot(context, projection, [original]);
  if (!snapshot) throw Error("snapshot");
  let rendering: SourceReplyRendering | undefined;
  let references: SourceReplyReferences | undefined;
  const resolved = resolveSourceReply(
    context,
    snapshot,
    {
      replyText: [
        { kind: "text", value: "Your original:\n" },
        { kind: "source", value: "h1" },
      ],
      completionContext: {
        mode: "relevant_prior_dialogue",
        complete: true,
        sourceSetId: projection.sourceSetId,
        relevantSourceIds: ["h1"],
        constraintSourceIds: [],
        referentSourceIds: [],
        pendingIntentSourceIds: [],
      },
    },
    (value) => {
      rendering = value;
      references = value.references
        ? {
            replySha256: value.references.replySha256,
            sources: [...value.references.sources],
          }
        : undefined;
    },
  );
  if (typeof resolved?.replyText !== "string" || !references || !rendering)
    throw Error("reply");
  const result = createV5ReplyStrategyResult({
    runtime,
    message,
    state: {} as State,
    responseId: "reply" as Memory["id"] & string,
    text: resolved.replyText,
    thought: "",
    sourceReplyRendering: rendering,
  });
  // Roundtrip through the canonical serialized memory shape, not a private map.
  const reply = JSON.parse(
    JSON.stringify(result.responseMessages[0]),
  ) as Memory;
  reply.createdAt = 2;
  return {
    original,
    reply,
    message,
    runtime,
    references,
    rendering,
    contextFor,
    context,
    snapshot,
  };
}
