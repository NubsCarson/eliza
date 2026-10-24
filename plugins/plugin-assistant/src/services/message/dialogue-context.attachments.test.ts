/** Prior messages keep their attachments in dialogue history. Memories are the
 * stored shapes from the 2026-10-18 Discord trajectories (268faq, 314j7m), where
 * the history showed "here's your image." without the image and the agent then
 * denied it could generate images. */
import {
  type ContextEvent,
  completionContextSources,
  createContextObject,
  type IAgentRuntime,
  type Memory,
  OWNER_PRIVATE_DESTINATION_DISCLOSURE_BASIS,
  type State,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { appendPriorDialogueEvents } from "./dialogue-context.ts";
import { loadHistoryReferences } from "./history-discovery.ts";
import { createSourceReplySnapshot, resolveSourceReply } from "./source-reply";
import { renderMessageHandlerModelInput } from "./stage1-input";

const runtime = {
  agentId: "agent",
  character: { name: "remilio nubilio" },
} as IAgentRuntime;
const GENERATED_PROMPT =
  "candid photograph of a young guy wearing a red and gray jacket, standing in front of an elephant enclosure at a zoo, looking straight at the camera, realistic smartphone photo, no watermark, no text overlay";
const request = {
  id: "request",
  roomId: "room",
  agentId: "agent",
  entityId: "user",
  createdAt: 1,
  content: {
    text: "can u try to gen that image again pls",
    senderName: "nubs",
    source: "discord",
  },
} as Memory;
// The GENERATE_MEDIA reply as stored (step-1792347848799-314j7m).
const generated = {
  id: "generated",
  roomId: "room",
  agentId: "agent",
  entityId: "agent",
  createdAt: 2,
  content: {
    text: "here's your image.",
    source: "discord",
    actions: ["GENERATE_MEDIA"],
    thought: "Generate the image.",
    attachments: [
      {
        id: "55996081-1122-416e-badd-add56c361caf",
        url: "https://blob.eliza.app/generations/images/658088ec/3b0705d0.jpg",
        title: "Generated_Image_2026-10-18T18-24-25.jpg",
        source: "media-generation",
        mimeType: "image/png",
        contentType: "image",
        description: GENERATED_PROMPT,
      },
    ],
  },
} as Memory;
// A Discord image the vision model described with a markdown title label.
const posted = {
  id: "posted",
  roomId: "room",
  agentId: "agent",
  entityId: "user",
  createdAt: 0,
  content: {
    text: "what is this image?",
    senderName: "nubs",
    source: "discord",
    attachments: [
      {
        id: "1560613494682951720",
        url: "https://cdn.discordapp.com/attachments/1478525775756923172/1560613494682951720/HMKNE9Ya4AAO4s0.jpeg",
        title: "Image Analysis",
        source: "Image",
        contentType: "image",
        description: `**Title:** Man in a red jacket at the zoo\n\n**Description:** ${"A man in a red-and-gray jacket stands before an elephant enclosure. ".repeat(12)}`,
      },
    ],
  },
} as Memory;
const message = {
  id: "current",
  roomId: "room",
  agentId: "agent",
  entityId: "user",
  createdAt: 3,
  content: { text: "LOL", source: "discord" },
} as Memory;

function render(memories: Memory[], recentInteractions: Memory[] = []) {
  const events: ContextEvent[] = [];
  appendPriorDialogueEvents(
    events,
    runtime,
    {
      data: {
        providers: {
          RECENT_MESSAGES: {
            data: {
              recentMessages: memories,
              recentInteractions,
              recentInteractionsDisclosure:
                OWNER_PRIVATE_DESTINATION_DISCLOSURE_BASIS,
            },
          },
        },
      },
    } as State,
    message,
    { includeOwnReplies: true },
  );
  return events;
}
const content = (events: ContextEvent[], id: string) => {
  const event = events.find((candidate) => candidate.id === id);
  if (!event || !("segment" in event)) throw Error(`missing ${id}`);
  return event.segment.content;
};

describe("attachments in prior dialogue", () => {
  it("renders the agent's generated image beside its reply, without URL, actions or thought", () => {
    const shown = content(render([request, generated]), "history:generated");
    expect(shown).toBe(
      `remilio nubilio: here's your image. [attachment 55996081-1122-416e-badd-add56c361caf: Generated_Image_2026-10-18T18-24-25.jpg; image/png; candid photograph of a young guy wearing a red and gray jacket, standing in front of an elephant enclosure at a zoo, looking straight at the camera,...]`,
    );
    expect(shown).not.toContain("https://");
    expect(shown).not.toContain("GENERATE_MEDIA");
    expect(shown).not.toContain("Generate the image.");
  });

  it("renders a user's image with a capped one-line description", () => {
    const shown = content(render([posted]), "history:posted");
    expect(shown).toMatch(
      /^nubs: what is this image\? \[attachment 1560613494682951720: Image Analysis; image; \*\*Title:\*\* Man in a red jacket at the zoo \*\*Description:\*\* A man .*\]$/,
    );
    const description = shown.slice(shown.indexOf("; image; ") + 9, -1);
    expect(description.length).toBeLessThanOrEqual(160);
    expect(shown).not.toContain("\n");
    expect(shown).not.toContain("cdn.discordapp.com");
  });

  it("keeps messages without attachments and the hN numbering unchanged", () => {
    const events = render([posted, request, generated]);
    expect(content(events, "history:request")).toBe(
      "nubs: can u try to gen that image again pls",
    );
    const context = createContextObject({
      id: "turn",
      metadata: { roomId: "room", messageId: message.id },
      events,
    });
    expect(
      completionContextSources(context).sources.map((source) => source.id),
    ).toEqual(["h1", "h2", "h3"]);
  });

  it("keeps an attachment-only message in history", () => {
    const uncaptioned = {
      ...generated,
      id: "uncaptioned",
      content: { ...generated.content, text: "" },
    } as Memory;
    const events = render([request, uncaptioned]);
    expect(content(events, "history:uncaptioned")).toBe(
      `remilio nubilio: [attachment 55996081-1122-416e-badd-add56c361caf: Generated_Image_2026-10-18T18-24-25.jpg; image/png; candid photograph of a young guy wearing a red and gray jacket, standing in front of an elephant enclosure at a zoo, looking straight at the camera,...]`,
    );
    const empty = {
      ...uncaptioned,
      id: "empty",
      content: { ...uncaptioned.content, attachments: [] },
    } as Memory;
    expect(
      render([request, empty]).some((event) => event.id === "history:empty"),
    ).toBe(false);
  });

  it("adds same-room descriptions and preserves complete cross-room attachment text", () => {
    const withText = {
      ...generated,
      content: {
        ...generated.content,
        attachments: [
          {
            ...generated.content.attachments?.[0],
            description: undefined,
            text: "FULL TRANSCRIPT",
          },
        ],
      },
    } as Memory;
    const elsewhere = { ...withText, id: "elsewhere", roomId: "dm" } as Memory;
    const sameRoom = content(render([withText]), "history:generated");
    expect(sameRoom).toBe(
      "remilio nubilio: here's your image. [attachment 55996081-1122-416e-badd-add56c361caf: Generated_Image_2026-10-18T18-24-25.jpg; image/png]",
    );
    expect(sameRoom).not.toContain("FULL TRANSCRIPT");
    const crossRoom = content(
      render([], [elsewhere]),
      "verified-cross-room:elsewhere",
    );
    expect(crossRoom).toContain("FULL TRANSCRIPT");
    expect(crossRoom).toContain("here's your image.");
  });

  it("finds a prior message by its attachment title", () => {
    const context = createContextObject({
      id: "turn",
      metadata: { roomId: "room", messageId: message.id },
      events: render([request, generated]),
    });
    const bound = completionContextSources(context);
    const { projection } = loadHistoryReferences(
      context,
      {
        sourceSetId: bound.sourceSetId,
        scope: { agentId: "agent", roomId: "room" },
        visibleEventIds: new Set(),
        loadedSourceIds: new Set(),
      },
      ["history:search:Generated_Image_2026-10-18T18-24-25.jpg"],
    );
    expect(projection?.searchResults?.[0]?.matchedSourceIds).toEqual(["h2"]);
  });

  it("still quotes the original text of a message with attachments", () => {
    const context = createContextObject({
      id: "turn",
      metadata: { roomId: "room", messageId: message.id },
      events: render([request, generated]),
    });
    const sourceSetId = completionContextSources(context).sourceSetId;
    const snapshot = createSourceReplySnapshot(
      context,
      {
        sourceSetId,
        scope: { agentId: "agent", roomId: "room" },
        visibleEventIds: new Set(["history:request", "history:generated"]),
        loadedSourceIds: new Set(),
      },
      [request, generated],
    );
    expect(snapshot?.originals.get("h2")).toBe("here's your image.");
    if (!snapshot) throw Error("snapshot");
    const resolved = resolveSourceReply(context, snapshot, {
      replyText: [
        { kind: "text", value: "I said: " },
        { kind: "source", value: "h2" },
      ],
      completionContext: {
        mode: "relevant_prior_dialogue",
        complete: true,
        sourceSetId,
        relevantSourceIds: ["h2"],
        constraintSourceIds: [],
        referentSourceIds: [],
        pendingIntentSourceIds: [],
      },
    });
    expect(resolved?.replyText).toBe("I said: \n\nhere's your image.");
  });

  // step-1792347872733-268faq: the transcript ended in "here's your image."
  // after two denials, with nothing showing that an image was delivered.
  it("replays 268faq: the Stage 1 transcript shows the delivered image", () => {
    const denial = {
      ...request,
      id: "denial",
      entityId: "agent",
      createdAt: -1,
      content: {
        text: "i don't have image gen hooked up here. i can read and describe them, not make them.",
        source: "discord",
      },
    } as Memory;
    const input = renderMessageHandlerModelInput(
      { character: { name: "remilio nubilio" } },
      { id: "turn", events: render([denial, request, generated]) },
      [],
      { groupTriage: true },
    );
    const wire = input.messages.map((entry) => entry.content).join("\n");
    expect(wire).toContain(
      "remilio nubilio: here's your image. [attachment 55996081-1122-416e-badd-add56c361caf: Generated_Image_2026-10-18T18-24-25.jpg; image/png; candid photograph",
    );
    expect(wire).not.toContain("blob.eliza.app");
  });
});
