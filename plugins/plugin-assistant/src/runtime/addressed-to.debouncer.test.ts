import type { Entity, IAgentRuntime, Memory, UUID } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  getAddressingMessageText,
  messageAddressedToOtherParticipant,
  messageVocativelyAddressesOtherParticipant,
  stripRecentChannelContextPrefix,
} from "./addressed-to.ts";

const AGENT_ID = "00000000-0000-0000-0000-000000000010" as UUID;
const ROOM_ID = "00000000-0000-0000-0000-000000000020" as UUID;
const NUBS_ID = "00000000-0000-0000-0000-000000000030" as UUID;
const YIKES_ID = "00000000-0000-0000-0000-000000000040" as UUID;

function makeRuntime(): IAgentRuntime {
  const entities: Entity[] = [
    { id: AGENT_ID, agentId: AGENT_ID, names: ["remilio nubilio"] },
    { id: NUBS_ID, agentId: AGENT_ID, names: ["nubs", "!nubs"] },
    { id: YIKES_ID, agentId: AGENT_ID, names: ["yikesawjeez", "yikeserino"] },
  ];
  return {
    agentId: AGENT_ID,
    character: { name: "remilio nubilio", username: "remilio" },
    getEntitiesForRoom: async () => entities,
  } as unknown as IAgentRuntime;
}

describe("Debouncer [Recent channel context] addressee anchoring", () => {
  it("strips leading [Recent channel context] block cleanly", () => {
    expect(
      stripRecentChannelContextPrefix(
        "[Recent channel context]\n! nubs: lol\n\nand what's my display name now?",
      ),
    ).toBe("and what's my display name now?");
    expect(stripRecentChannelContextPrefix("hey nubs check this")).toBe(
      "hey nubs check this",
    );
  });

  it("does NOT suppress follow-up when another participant name appears only in folded [Recent channel context]", async () => {
    const runtime = makeRuntime();
    const message: Memory = {
      id: "00000000-0000-0000-0000-000000000099" as UUID,
      entityId: YIKES_ID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      content: {
        text: "[Recent channel context]\n! nubs: nice\n\nand what's my display name now?",
        currentMessageText:
          "[Recent channel context]\n! nubs: nice\n\nand what's my display name now?",
        addressingContent: "and what's my display name now?",
      },
    };

    expect(getAddressingMessageText(message)).toBe(
      "and what's my display name now?",
    );
    expect(
      await messageAddressedToOtherParticipant({
        runtime,
        message,
        addressedTo: ["nubs"],
      }),
    ).toBe(false);
    expect(
      await messageVocativelyAddressesOtherParticipant({ runtime, message }),
    ).toBe(false);
  });

  it("does NOT suppress even when addressingContent is absent and only [Recent channel context] prefix is present", async () => {
    const runtime = makeRuntime();
    const message: Memory = {
      id: "00000000-0000-0000-0000-000000000100" as UUID,
      entityId: YIKES_ID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      content: {
        text: "[Recent channel context]\nnubs: hey\n\nand what's my display name now?",
      },
    };

    expect(
      await messageAddressedToOtherParticipant({
        runtime,
        message,
        addressedTo: ["nubs"],
      }),
    ).toBe(false);
    expect(
      await messageVocativelyAddressesOtherParticipant({ runtime, message }),
    ).toBe(false);
  });

  it("still suppresses when the anchor message itself genuinely addresses another participant", async () => {
    const runtime = makeRuntime();
    const message: Memory = {
      id: "00000000-0000-0000-0000-000000000101" as UUID,
      entityId: YIKES_ID,
      agentId: AGENT_ID,
      roomId: ROOM_ID,
      content: {
        text: "[Recent channel context]\nremilio: done\n\nhey nubs what do you think?",
        addressingContent: "hey nubs what do you think?",
      },
    };

    expect(
      await messageAddressedToOtherParticipant({
        runtime,
        message,
        addressedTo: ["nubs"],
      }),
    ).toBe(true);
    expect(
      await messageVocativelyAddressesOtherParticipant({ runtime, message }),
    ).toBe(true);
  });
});
