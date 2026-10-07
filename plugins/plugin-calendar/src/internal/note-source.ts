/** Validates the cross-domain Notes reference before calendar preparation or dispatch. */

import type { CalendarNoteSourceReference } from "@elizaos/contracts";
import { type ActionResult, ElizaError } from "@elizaos/core";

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

function wellFormedNoteSource(
  value: unknown,
): CalendarNoteSourceReference | undefined {
  try {
    return parseCalendarNoteSource(value);
  } catch {
    // error-policy:J3 A malformed entry in another action's result is not a
    // Notes reference; it grants nothing and the remaining entries still count.
    return undefined;
  }
}

/** sourceNote references returned by successful Notes reads earlier in this turn. */
export function notesReadSourceReferences(
  results: readonly ActionResult[] | undefined,
): CalendarNoteSourceReference[] {
  const references: CalendarNoteSourceReference[] = [];
  for (const result of results ?? []) {
    const notes = result.success === true ? result.data?.notes : undefined;
    if (!Array.isArray(notes)) continue;
    for (const note of notes) {
      const reference =
        note !== null && typeof note === "object" && "sourceNote" in note
          ? wellFormedNoteSource(note.sourceNote)
          : undefined;
      if (reference) references.push(reference);
    }
  }
  return references;
}

export type PlannerNoteSourceAdmission =
  /** No reference was supplied. */
  | { kind: "absent" }
  /** Copied from a Notes read, or naming a note the user named; the service verifies it. */
  | { kind: "admitted"; value: unknown }
  /** This turn read Notes, but the reference is not one of the returned ones. */
  | { kind: "ungrounded" }
  /** Nothing read or named a note, so the planner authored the reference. */
  | { kind: "invented" };

/**
 * A planner may only copy sourceNote; it cannot author one. Only a Notes read
 * in this turn or a note ID the requester typed can ground it, the same rule
 * that gates planner-supplied attendees and recurrence on user evidence.
 */
export function admitPlannerCalendarNoteSource(args: {
  value: unknown;
  notesReadReferences: readonly CalendarNoteSourceReference[];
  authorizingUserTexts: ReadonlyArray<string | null | undefined>;
}): PlannerNoteSourceAdmission {
  const { value } = args;
  if (value === undefined || value === null) return { kind: "absent" };
  const supplied =
    typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  if (
    supplied &&
    args.notesReadReferences.some(
      (reference) =>
        reference.agentId === supplied.agentId &&
        reference.noteId === supplied.noteId &&
        reference.contentHash === supplied.contentHash,
    )
  ) {
    return { kind: "admitted", value };
  }
  // Fresh references are in front of the planner; anything else is a copy
  // error it can repair from the recorded result.
  if (args.notesReadReferences.length > 0) return { kind: "ungrounded" };
  // A note the user named is part of the request. Its reference reaches the
  // service, which reports a stale or foreign source instead of dropping it.
  const noteId =
    typeof supplied?.noteId === "string" ? supplied.noteId.trim() : "";
  if (
    noteId &&
    args.authorizingUserTexts.some(
      (text) =>
        typeof text === "string" &&
        text
          .split(/[^\p{L}\p{N}._:-]+/u)
          .some((token) => token.replace(/[.:]+$/, "") === noteId),
    )
  ) {
    return { kind: "admitted", value };
  }
  return { kind: "invented" };
}
