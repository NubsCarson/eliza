/**
 * Exposes the complete authorized cross-platform conversation history inline,
 * with a room index for exact storage-backed reads when a permitted
 * memory-read action exists. Current dialogue stays in RECENT_MESSAGES;
 * relevant-conversations independently recalls matching historical evidence.
 * The provider renders one of two complete representations and never a
 * shortened or partial body set: every authorized body inline, or — only when
 * that rendering exceeds the inline limit AND a permitted memory-read action
 * can page every stored body back — a body-free room manifest naming each
 * room, its message count and the exact read contract. Without such an action
 * the bodies stay inline and a genuine model input boundary rejects
 * explicitly. Automation/page rooms are excluded and owner-private disclosure
 * is checked before identity expansion or history reads.
 */
import {
  actionGateRejection,
  buildCrossWorldConversationAccessContext,
  getModelFallbackChain,
  getValidationKeywordTerms,
  type IAgentRuntime,
  type Media,
  type Memory,
  ModelType,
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

import { dedupeHygienicDialogueMessages } from "@elizaos/plugin-assistant";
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

/** Operator override (positive integer) for the inline rendering's size limit, in characters. */
export const RECENT_CONVERSATIONS_MAX_INLINE_CHARS_SETTING =
  "RECENT_CONVERSATIONS_MAX_INLINE_CHARS";
/**
 * Inline limit when no override is set and some reachable planner model
 * declares no context window: ~27K estimated tokens, about 20% of a 131K
 * window (live: Cerebras registers no window, while a 1M-char history was
 * rejected at 297K tokens against its 131,072-token limit).
 */
export const DEFAULT_RECENT_CONVERSATIONS_MAX_INLINE_CHARS = 96_000;
/** Share of the smallest declared planner window the inline history may fill. */
const INLINE_WINDOW_SHARE = 0.2;
/** Inverse of core `estimateTokensFromChars` (3.5 chars per estimated token). */
const CHARS_PER_ESTIMATED_TOKEN = 3.5;

/**
 * Smallest context window declared by every model the planner can reach
 * through its fallback chain, or undefined when any reachable registration
 * leaves its window undeclared (an unknown window must not widen the limit).
 */
function declaredPlannerWindowTokens(
  runtime: IAgentRuntime,
): number | undefined {
  const chain = new Set(getModelFallbackChain(ModelType.ACTION_PLANNER));
  const windows = (runtime.getModelRegistrations?.() ?? [])
    .filter((registration) => chain.has(registration.modelType))
    .map((registration) => registration.metadata?.contextWindowTokens);
  if (windows.length === 0) return undefined;
  const declared = windows.filter(
    (tokens): tokens is number =>
      typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0,
  );
  return declared.length === windows.length ? Math.min(...declared) : undefined;
}

/** Explicit setting, else a share of the declared planner window, else the default. */
export function resolveRecentConversationsMaxInlineChars(
  runtime: IAgentRuntime,
): number {
  const raw = runtime.getSetting(RECENT_CONVERSATIONS_MAX_INLINE_CHARS_SETTING);
  const configured =
    typeof raw === "number" || (typeof raw === "string" && raw.trim())
      ? Number(raw)
      : Number.NaN;
  if (Number.isSafeInteger(configured) && configured > 0) return configured;
  const windowTokens = declaredPlannerWindowTokens(runtime);
  return windowTokens === undefined
    ? DEFAULT_RECENT_CONVERSATIONS_MAX_INLINE_CHARS
    : Math.max(
        1,
        Math.floor(
          windowTokens * INLINE_WINDOW_SHARE * CHARS_PER_ESTIMATED_TOKEN,
        ),
      );
}

export const recentConversationsProvider: Provider = {
  name: "recent-conversations",
  description:
    "Complete authorized cross-platform conversation history, or a complete room manifest with an exact read contract when the history exceeds the inline limit.",
  descriptionCompressed:
    "authorized cross platform conversation history room index manifest stored recall",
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
      // Read the complete authorized set: it is either rendered inline in full
      // or, when oversize and a recall action exists, counted per room for a
      // body-free manifest. It is never truncated to a partial body set.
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
      const sorted = [...byRoom.values()]
        .flatMap((roomMemories) =>
          dedupeHygienicDialogueMessages(
            roomMemories.sort(
              (left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0),
            ),
            runtime.agentId,
          ),
        )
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

      const lines = ["Stored conversations (complete authorized history):"];
      for (const memory of sorted) {
        const room = roomCache.get(memory.roomId) ?? null;
        const body = toWellFormedUnicode(memory.content.text ?? "");
        const attachments = attachmentPromptSummary(
          memory.content.attachments ?? [],
        );
        lines.push(
          `${roomSourceTag(room)} ${formatRelativeTimestampPrefix(memory.createdAt)}${formatSpeakerLabel(runtime, memory)}: ${[body, attachments].filter(Boolean).join(" ")}`,
        );
      }
      const recallCall = recallAction
        ? `${recallAction.name}${recallAction.name === "MEMORY" ? " action=search" : ""}`
        : undefined;
      if (recallCall) {
        lines.push(
          "",
          `Room index for exact reads with ${recallCall}, type=messages and a roomId below:`,
          ...rooms.map((room) => `- ${room.label} roomId=${room.id}`),
        );
      }
      const inlineText = lines.join("\n");
      const maxInlineChars = resolveRecentConversationsMaxInlineChars(runtime);
      const oversize = inlineText.length > maxInlineChars;
      if (!oversize || !recallCall) {
        if (oversize) {
          // No permitted action can read these bodies back, so a manifest
          // would make them unreachable. Keep them complete; past the real
          // model boundary the planner rejects with a typed overflow.
          runtime.logger.warn(
            {
              src: "recent-conversations",
              inlineChars: inlineText.length,
              maxInlineChars,
              messageCount: sorted.length,
              roomCount: rooms.length,
            },
            "Cross-room history exceeds the inline limit but no permitted memory-read action exists; keeping every body inline",
          );
        }
        // No `overflowText`: an estimated budget must not swap these bodies
        // for a body-free index. A genuine model input boundary rejects.
        return {
          text: inlineText,
          values: {
            recentConversationCount: sorted.length,
            recentConversationRoomCount: rooms.length,
            recentConversationsInline: true,
          },
          data: { rooms, inline: true, ...(oversize ? { oversize } : {}) },
        };
      }

      // Oversize with a permitted reader: one atomic body-free manifest. Every
      // authorized room with stored messages is listed with its exact count,
      // and the read contract pages each room completely on demand.
      const stats = new Map<string, { count: number; newest: number }>();
      for (const memory of sorted) {
        const entry = stats.get(memory.roomId) ?? { count: 0, newest: 0 };
        entry.count += 1;
        entry.newest = Math.max(entry.newest, memory.createdAt ?? 0);
        stats.set(memory.roomId, entry);
      }
      const indexedRooms = rooms
        .filter((room) => stats.has(room.id))
        .sort(
          (left, right) =>
            (stats.get(right.id)?.newest ?? 0) -
            (stats.get(left.id)?.newest ?? 0),
        );
      runtime.logger.debug(
        {
          src: "recent-conversations",
          inlineChars: inlineText.length,
          maxInlineChars,
          messageCount: sorted.length,
          roomCount: indexedRooms.length,
        },
        "Cross-room history exceeds the inline limit; providing the complete room manifest with on-demand reads",
      );
      const manifestText = [
        `Stored conversation manifest (bodies not inline: the complete authorized cross-room history is ${inlineText.length} characters, above the ${maxInlineChars}-character inline limit):`,
        `${sorted.length} stored message(s) across ${indexedRooms.length} authorized room(s). Every body remains stored and readable on demand. This is a room index, not a summary or a claim about what was said.`,
        "Use current dialogue and relevant recalled evidence for continuity. If an answer needs history not already present, select the memory context and read it before answering; do not guess or treat this index as empty history.",
        `Read with ${recallCall}, author=any, type=messages and an exact roomId below. query optionally narrows by text; an empty or omitted query reads the whole room. Request a limit and follow nextOffset/snapshot with identical filters until the needed range is complete. Never treat a page as all history.`,
        ...indexedRooms.map((room) => {
          const entry = stats.get(room.id);
          const newest = formatRelativeTimestamp(entry?.newest);
          return `- ${room.label} roomId=${room.id} messages=${entry?.count ?? 0}${newest ? ` newest=${newest}` : ""}`;
        }),
      ].join("\n");
      return {
        text: manifestText,
        values: {
          recentConversationCount: sorted.length,
          recentConversationRoomCount: rooms.length,
          recentConversationsInline: false,
        },
        data: {
          rooms,
          inline: false,
          inlineChars: inlineText.length,
          maxInlineChars,
        },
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
