/** Validates the cross-domain Notes reference before calendar preparation or dispatch. */

import type { CalendarNoteSourceReference } from "@elizaos/contracts";
import { type ActionResult, ElizaError } from "@elizaos/core";
import { userTextTokens } from "./detail.js";

export function parseCalendarNoteSource(
  value: unknown,
): CalendarNoteSourceReference | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value !== "object" ||
    !("agentId" in value) ||
    typeof value.agentId !== "string" ||
    !value.agentId ||
    !("noteId" in value) ||
    typeof value.noteId !== "string" ||
    !value.noteId ||
    !("contentHash" in value) ||
    typeof value.contentHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.contentHash)
  ) {
    throw new ElizaError(
      "Use the complete sourceNote reference from the exact Notes read.",
      {
        code: "CALENDAR_NOTE_SOURCE_INVALID",
        severity: "ephemeral",
      },
    );
  }
  return {
    agentId: value.agentId,
    noteId: value.noteId,
    contentHash: value.contentHash,
  };
}

/**
 * A planner may copy sourceNote but not author it: it has an origin only when
 * this turn read Notes or the user typed its note ID. The service verifies it.
 */
export function plannerNoteSourceHasOrigin(
  value: unknown,
  previousResults: readonly ActionResult[] | undefined,
  userTexts: ReadonlyArray<string | null | undefined>,
): boolean {
  const notesRead = (previousResults ?? []).some(
    (result) =>
      result.success === true &&
      Array.isArray(result.data?.notes) &&
      result.data.notes.some(
        (note: unknown) =>
          note !== null && typeof note === "object" && "sourceNote" in note,
      ),
  );
  if (notesRead) return true;
  const noteId =
    value !== null && typeof value === "object" && "noteId" in value
      ? value.noteId
      : undefined;
  return (
    typeof noteId === "string" &&
    userTextTokens(userTexts).has(noteId.trim().toLowerCase())
  );
}
