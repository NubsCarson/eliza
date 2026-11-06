/**
 * Exposes the authorized cross-platform conversation history inline, with a
 * room index for exact storage-backed reads when a permitted memory-read
 * action exists. Current dialogue stays in RECENT_MESSAGES;
 * relevant-conversations independently recalls matching historical evidence.
 * Without a permitted memory-read action every authorized body is inline.
 * With one, the newest bodies are inline within the per-turn history budget
 * (HISTORY_TURN_CHAR_BUDGET, the same fixed budget as current-room history,
 * not an estimate of the model's window), and the older ones are announced
 * with per-room counts and the exact read contract that pages them back. The
 * result then also declares `overflowText`: a body-free room manifest that
 * the planner renders instead only after the model rejected the input at its
 * context limit. Automation/page rooms are excluded and owner-private
 * disclosure is checked before identity expansion or history reads.
 */
import {
  actionGateRejection,
  buildCrossWorldConversationAccessContext,
  getValidationKeywordTerms,
  type IAgentRuntime,
  type Media,
  type Memory,
  markOwnerExclusiveDisclosureUsed,
  OWNER_PRIVATE_DESTINATION_DISCLOSURE_BASIS,
  type Provider,
  type ProviderResult,
  type Room,
  recordOwnerExclusiveSuppression,
  revalidateOwnerExclusiveDisclosure,
  type State,
  toWellFormedUnicode,
  type UUID,
} from "@elizaos/core";

import {
  dedupeHygienicDialogueMessages,
  HISTORY_TURN_CHAR_BUDGET,
} from "@elizaos/plugin-assistant";
import {
  extractConversationMetadataFromRoom,
  isAutomationConversationMetadata,
  isPageScopedConversationMetadata,
} from "../api/conversation-metadata.ts";
import {
  formatRelativeTimestamp,
  formatRelativeTimestampPrefix,
  formatSpeakerLabel,
  roomSourceTag,
} from "../shared/conversation-format.ts";

function attachmentPromptSummary(attachments: readonly Media[]): string {
  return attachments
    .map((attachment) => {
      const label =
        attachment.filename ??
        attachment.title ??
        attachment.id ??
        "attachment";
      const mediaType = attachment.mimeType ?? attachment.contentType;
      const readableContent = attachment.text ?? attachment.description;
      return `[attachment: ${toWellFormedUnicode(label)}${mediaType ? `; ${mediaType}` : ""}${readableContent ? `; ${toWellFormedUnicode(readableContent)}` : ""}]`;
    })
    .join(" ");
}

export const recentConversationsProvider: Provider = {
  name: "recent-conversations",
  description:
    "Authorized cross-platform conversation history, newest first, with a room index for storage-backed recall of older messages.",
  descriptionCompressed:
    "authorized cross platform conversation history room index stored recall",
  dynamic: true,
  // Cross-room originals load for selected recall contexts; current-room
  // dialogue remains available independently through RECENT_MESSAGES.
  position: 5,
  relevanceKeywords: getValidationKeywordTerms(
    "provider.recentConversations.relevance",
    {
      includeAllLocales: true,
    },
  ),
  contexts: ["memory", "messaging"],
  contextGate: { anyOf: ["memory", "messaging"] },
  cacheStable: false,
  cacheScope: "turn",
  // roleGate ADMIN is enforced by applyPluginRoleGating (#12087 Item 14); the
  // declared gate is authoritative, not the handler body.
  roleGate: { minRole: "ADMIN" },

  async get(
    runtime: IAgentRuntime,
    message: Memory,
    _state: State,
  ): Promise<ProviderResult> {
    const entityId = message.entityId as UUID | undefined;
    if (!entityId) {
      return { text: "", values: {}, data: {} };
    }

    try {
      const currentRoom = await runtime.getRoom(message.roomId);
      const currentMeta = extractConversationMetadataFromRoom(currentRoom);
      if (
        isAutomationConversationMetadata(currentMeta) ||
        isPageScopedConversationMetadata(currentMeta)
      ) {
        return { text: "", values: {}, data: {} };
      }

      // Every result from this provider can disclose another destination's
      // history. Revalidate the live audience before resolving identities or
      // reading rooms so a group/thread destination cannot probe private
      // cross-platform context through either output or query side effects.
      const disclosure = await revalidateOwnerExclusiveDisclosure(
        runtime,
        message,
      );
      if (
        !disclosure.allowed ||
        disclosure.basis !== OWNER_PRIVATE_DESTINATION_DISCLOSURE_BASIS
      ) {
        if (!disclosure.allowed) {
          recordOwnerExclusiveSuppression(message, disclosure.reason);
        }
        return { text: "", values: {}, data: {} };
      }

      const accessContext = await buildCrossWorldConversationAccessContext(
        runtime,
        message,
      );
      const recentMessagesOwnsCurrentRoom = runtime.providers?.some(
        (provider) => provider.name?.trim().toUpperCase() === "RECENT_MESSAGES",
      );
      const roomIds = (accessContext.authorizedRoomIds ?? []).filter(
        (roomId) => !recentMessagesOwnsCurrentRoom || roomId !== message.roomId,
      );
      if (!roomIds || roomIds.length === 0) {
        return { text: "", values: {}, data: {} };
      }

      const recallAction = runtime.actions?.find((action) => {
        if (action.name !== "MEMORY_SEARCH" && action.name !== "MEMORY") {
          return false;
        }
        const rejection = actionGateRejection(action, {
          message,
          userRoles: accessContext.role ? [accessContext.role] : [],
          // This manifest tells the response router to select memory when
          // needed; context selection has not happened yet. Every other gate
          // must already admit the action, and execution rechecks all gates.
          activeContexts: ["memory"],
        });
        return rejection === undefined;
      });
      // Read the complete authorized set: the room index counts every stored
      // message even when only the newest bodies fit inline.
      const memories = await runtime.getMemoriesByRoomIds({
        tableName: "messages",
        roomIds,
        accessContext,
      });
      // Share RECENT_MESSAGES source hygiene: only identical copies of the
      // same source ID collapse. Distinct connector records and repeated turns
      // keep their provenance even when their visible text is identical.
      const byRoom = new Map<string, Memory[]>();
      for (const memory of memories) {
        if (
          !(
            Boolean(memory.content.text) ||
            (memory.content.attachments?.length ?? 0) > 0
          )
        ) {
          continue;
        }
        const bucket = byRoom.get(memory.roomId) ?? [];
        bucket.push(memory);
        byRoom.set(memory.roomId, bucket);
      }
      for (const [roomId, roomMemories] of byRoom) {
        byRoom.set(
          roomId,
          dedupeHygienicDialogueMessages(
            roomMemories.sort(
              (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0),
            ),
            runtime.agentId,
          ),
        );
      }
      const sorted = [...byRoom.values()]
        .flat()
        .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0));
      if (sorted.length === 0) {
        return { text: "", values: {}, data: {} };
      }

      // Resolve room labels in one adapter read. Missing cosmetic labels do not
      // remove an authorized room from the manifest or widen disclosure.
      const roomCache = new Map<string, Room | null>();
      for (const roomId of roomIds) roomCache.set(roomId, null);
      const resultRoomIds = Array.from(roomCache.keys()) as UUID[];
      try {
        for (const room of await runtime.getRoomsByIds(resultRoomIds)) {
          if (room.id) roomCache.set(room.id, room);
        }
      } catch (error) {
        // error-policy:J4 source tags degrade to untagged while the complete
        // eligible message set remains visible and diagnostics record failure.
        runtime.reportError("RecentConversationsProvider.roomTags", error, {
          roomIds: resultRoomIds,
        });
      }

      const rooms = roomIds.map((roomId) => {
        const room = roomCache.get(roomId) ?? null;
        return {
          id: roomId,
          source: room?.source ?? null,
          name: room?.name ?? null,
          label: toWellFormedUnicode(roomSourceTag(room)),
        };
      });
      markOwnerExclusiveDisclosureUsed(message);

      const recallCall = recallAction
        ? `${recallAction.name}${recallAction.name === "MEMORY" ? " action=search" : ""}`
        : undefined;
      // Only a permitted reader can page omitted bodies back, so only then does
      // the per-turn history budget cap what is inline; the newest body stays.
      const bodyLines: string[] = [];
      let used = 0;
      for (const memory of sorted) {
        const room = roomCache.get(memory.roomId) ?? null;
        const body = toWellFormedUnicode(memory.content.text ?? "");
        const attachments = attachmentPromptSummary(
          memory.content.attachments ?? [],
        );
        const line = `${roomSourceTag(room)} ${formatRelativeTimestampPrefix(memory.createdAt)}${formatSpeakerLabel(runtime, memory)}: ${[body, attachments].filter(Boolean).join(" ")}`;
        used += line.length;
        if (
          recallCall &&
          used > HISTORY_TURN_CHAR_BUDGET &&
          bodyLines.length > 0
        ) {
          break;
        }
        bodyLines.push(line);
      }
      const omitted = sorted.length - bodyLines.length;
      const lines = [
        omitted === 0
          ? "Stored conversations (complete authorized history):"
          : `Stored conversations (newest ${bodyLines.length} of ${sorted.length} authorized messages):`,
        ...bodyLines,
      ];
      // Without a permitted reader a manifest would leave the bodies
      // unreachable, so none is declared. With one, every authorized room with
      // stored messages is listed with its exact count, and the read contract
      // pages each room completely on demand.
      let overflowText: string | undefined;
      if (recallCall) {
        const indexedRooms = rooms
          .flatMap((room) => {
            const list = byRoom.get(room.id);
            return list
              ? [
                  {
                    room,
                    count: list.length,
                    newest: list.at(-1)?.createdAt ?? 0,
                  },
                ]
              : [];
          })
          .sort((left, right) => right.newest - left.newest);
        const readContract = `Read with ${recallCall}, author=any, type=messages and an exact roomId below. query optionally narrows by text; an empty or omitted query reads the whole room. Request a limit and follow nextOffset/snapshot with identical filters until the needed range is complete. Never treat a page as all history.`;
        const roomLines = indexedRooms.map(({ room, count, newest }) => {
          const age = formatRelativeTimestamp(newest);
          return `- ${room.label} roomId=${room.id} messages=${count}${age ? ` newest=${age}` : ""}`;
        });
        lines.push(
          "",
          ...(omitted === 0
            ? [
                `Room index for exact reads with ${recallCall}, type=messages and a roomId below:`,
                ...rooms.map((room) => `- ${room.label} roomId=${room.id}`),
              ]
            : [
                `${omitted} older stored message(s) are not inline. They remain stored and readable; do not infer first, earliest, never or absence from the shown messages.`,
                readContract,
                ...roomLines,
              ]),
        );
        overflowText = [
          "Stored conversation manifest (bodies not inline: the complete authorized cross-room history did not fit the model's input):",
          `${sorted.length} stored message(s) across ${indexedRooms.length} authorized room(s). Every body remains stored and readable on demand. This is a room index, not a summary or a claim about what was said.`,
          "Use current dialogue and relevant recalled evidence for continuity. If an answer needs history not already present, select the memory context and read it before answering; do not guess or treat this index as empty history.",
          readContract,
          ...roomLines,
        ].join("\n");
      }
      return {
        text: lines.join("\n"),
        ...(overflowText ? { overflowText } : {}),
        values: {
          recentConversationCount: sorted.length,
          recentConversationInlineCount: bodyLines.length,
          recentConversationRoomCount: rooms.length,
        },
        data: { rooms },
      };
    } catch (error) {
      // error-policy:J4 expose retrieval failure before a direct response can mistake it for empty history.
      runtime.reportError("RecentConversationsProvider", error, {
        entityId: message.entityId,
        roomId: message.roomId,
      });
      return {
        text: "Cross-room history is unavailable because retrieval failed. Do not infer that no prior discussion exists; use an authorized recall tool if available or state the gap.",
        values: {},
        data: { recallUnavailable: true },
      };
    }
  },
};
