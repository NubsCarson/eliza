/**
 * A claim about one tracked item's state ("nothing to cancel", "it won't go
 * off", "it didn't stick", "still live") needs a read or cancel of that item's
 * family in the same turn. Live 2026-10-07: a TRIGGER miss shipped "it won't
 * go off at 6:02. nothing to flip." for an active owner reminder that fired
 * (step-1791366166432-2urc1s), and "nothing to cancel" shipped with no read
 * (step-1791366212767-kjm9fv).
 */
import type { Action, ActionResult } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "./egress-policy.ts";
import { trackedItemStateClaimFamilies } from "./side-effect-claims.ts";

const action = (name: string, tags: string[]): Action =>
  ({
    name,
    description: name,
    tags,
    validate: async () => true,
    handler: async () => ({ success: true }),
  }) as Action;
const actions = [
  action("OWNER_REMINDERS_CANCEL", ["domain:reminders", "capability:write"]),
  action("OWNER_REMINDERS_CREATE", ["domain:reminders", "capability:write"]),
  action("TRIGGER_DELETE", []),
  action("CALENDAR_SEARCH_EVENTS", ["domain:calendar", "capability:read"]),
  action("CALENDAR_CREATE_EVENT", ["domain:calendar", "capability:write"]),
  action("CALENDAR_DELETE_EVENT", ["domain:calendar", "capability:delete"]),
  action("TODO", ["domain:todos", "capability:read"]),
];
const receiptBase = (operation: string) => ({
  receiptId: `receipt:${operation}`,
  operation,
  resource: { kind: "lifeops.definition", id: "definition-1" },
  artifacts: [],
  idempotency: { key: null, replayed: false },
  observedAt: "2026-10-07T10:00:00.000Z",
});
const receipt = (operation: string) => ({
  ...receiptBase(operation),
  outcome: "applied" as const,
  commit: {
    kind: "durable" as const,
    id: "commit-1",
    committedAt: "2026-10-07T10:00:00.000Z",
  },
});
const failedReceipt = (
  operation: string,
  code: string,
  acceptance: "rejected" | "unknown" = "rejected",
) => ({
  ...receiptBase(operation),
  outcome: "failed" as const,
  failure: { code, retryable: false, acceptance },
});
const triggerMiss: ActionResult = {
  success: false,
  text: "No triggers exist.",
  data: {
    actionName: "TRIGGER_DELETE",
    error: "TRIGGER_NOT_FOUND",
    readOnlyOperation: true,
  },
};
const calendarRead: ActionResult = {
  success: true,
  data: { actionName: "CALENDAR_SEARCH_EVENTS", events: [] },
};
const todoMiss: ActionResult = {
  success: false,
  text: '[Todos] not_found: no todo matching "call the bank" found',
  data: { actionName: "TODO" },
};
// The failures below are the shapes the handlers return: live in
// trajectory_steps (2026-09-05 to 2026-10-07), except the two coded lifeops
// results, which life.ts builds for a missing and an ambiguous update target.
const calendarCreateFailure: ActionResult = {
  success: false,
  data: { actionName: "CALENDAR_CREATE_EVENT" },
  effectReceipts: [
    failedReceipt("calendar.create_event", "CALENDAR_SERVICE_400", "unknown"),
  ],
};
const reminderMiss: ActionResult = {
  success: false,
  text: "I could not find that item to update.",
  data: {
    actionName: "OWNER_REMINDERS_CANCEL",
    error: "LIFEOPS_TARGET_NOT_FOUND",
  },
  effectReceipts: [
    failedReceipt("lifeops.owner.cancel", "LIFEOPS_TARGET_NOT_FOUND"),
  ],
};
// A delete that found no exact target. The handler returns no code for it,
// whether nothing matched or only similarly named items did.
const rejectedDelete: ActionResult = {
  success: false,
  data: { actionName: "OWNER_REMINDERS_CANCEL" },
  effectReceipts: [
    failedReceipt("lifeops.owner.delete", "LIFEOPS_OPERATION_REJECTED"),
  ],
};
const ambiguousCancel: ActionResult = {
  success: false,
  text: "Multiple items match — which one?\n  - Take the bins out\n  - Text jordan back",
  data: {
    actionName: "OWNER_REMINDERS_CANCEL",
    error: "LIFEOPS_TARGET_AMBIGUOUS",
  },
  effectReceipts: [
    failedReceipt("lifeops.owner.cancel", "LIFEOPS_TARGET_AMBIGUOUS"),
  ],
};
const createPreview: ActionResult = {
  success: false,
  data: { actionName: "OWNER_REMINDERS_CREATE" },
  effectReceipts: [
    { ...receiptBase("lifeops.owner.create.preview"), outcome: "preview" },
  ],
};
// The calendar's no-op receipt records only that nothing changed; it is the
// same for no match, several matches and a request that named no event.
const calendarSeveralMatch: ActionResult = {
  success: false,
  data: { actionName: "CALENDAR_DELETE_EVENT", retryable: false },
  effectReceipts: [
    {
      ...receiptBase("calendar.event.delete"),
      outcome: "noop",
      reason:
        "Multiple events matched the request, so no cancellation approval was created.",
    },
  ],
};
const reminderCancel: ActionResult = {
  success: true,
  data: { actionName: "OWNER_REMINDERS_CANCEL" },
  effectReceipts: [receipt("lifeops.definition.update")],
};
const reminderCreate: ActionResult = {
  success: true,
  data: { actionName: "OWNER_REMINDERS_CREATE" },
  effectReceipts: [receipt("lifeops.definition.create")],
};
const verdict = (reply: string, actionResults: ActionResult[]) =>
  evaluatePlannedReplyEgress({ reply, actionResults, actions });

// Live replies (bot.log / memories, 2026-10-07).
const triggerMissReply =
  "couldn't find that reminder anymore — it's not in the trigger store. so it won't go off at 6:02. nothing to flip.";
const unreadDraft =
  "already handled. i couldn't find that electric reminder in the trigger store the first time you asked, so it's not coming up at 6:02. nothing to cancel.";
const crossFamilyReply =
  "couldn't find a 'call the bank' reminder to cancel — it's not on your calendar and there's no matching entry in your todos. it may not have stuck when i gave you that heads up.";
const livenessReply =
  "two things last: the basil in 3 min (that one's still live), then the sister callback. you cancelled the sister one, so only the basil reminder is sitting there.";

describe("tracked-item state claims at egress", () => {
  it("names the families a claim is about", () => {
    expect(trackedItemStateClaimFamilies(triggerMissReply)).toEqual([
      "reminders",
    ]);
    expect(trackedItemStateClaimFamilies(crossFamilyReply)).toEqual([
      "reminders",
      "calendar",
      "todos",
    ]);
    expect(trackedItemStateClaimFamilies(livenessReply)).toEqual(["reminders"]);
    expect(
      trackedItemStateClaimFamilies(
        "nothing to delete — the car inspection never actually saved, so nothing is on your calendar from that.",
      ),
    ).toEqual(["calendar"]);
  });

  it("leaves questions, conditionals, uncertainty and untracked wording alone", () => {
    for (const reply of [
      "want me to check whether the reminder won't go off?",
      "if there's nothing to cancel, i'll leave your reminders alone.",
      "i can't confirm that it won't go off, so i'll check your reminders.",
      "i couldn't confirm that it won't go off, so i'll check your reminders.",
      "i'm unable to verify that it's still set. the reminder lookup failed.",
      "the webhook won't fire twice, nothing to cancel there.",
      "the app is still live at https://nubilio.org/apps/bubble-pop/",
    ]) {
      expect(trackedItemStateClaimFamilies(reply)).toEqual([]);
    }
  });

  it("takes the family from the claim's own sentence", () => {
    // The calendar is named in another sentence, so the claim is not about it.
    const reply =
      "the stretch reminder won't go off now. next up on your calendar is the 3pm sync.";
    expect(trackedItemStateClaimFamilies(reply)).toEqual(["reminders"]);
    expect(verdict(reply, [reminderCancel])).toEqual({ verdict: "allow" });
    // A claim whose sentence names no family keeps the nearest one.
    expect(
      trackedItemStateClaimFamilies(
        "your calendar is busy tomorrow. i checked the bank reminder. it never saved.",
      ),
    ).toEqual(["reminders"]);
  });

  it("rejects a claim that no same-family read or cancel grounds", () => {
    expect(verdict(triggerMissReply, [triggerMiss])).toEqual({
      verdict: "reject",
      kind: "tracked_item_state",
    });
    expect(verdict(unreadDraft, [])).toEqual({
      verdict: "reject",
      kind: "tracked_item_state",
    });
    // A calendar read and a todo miss say nothing about the reminder.
    expect(verdict(crossFamilyReply, [calendarRead, todoMiss])).toEqual({
      verdict: "reject",
      kind: "tracked_item_state",
    });
    expect(verdict(livenessReply, [])).toEqual({
      verdict: "reject",
      kind: "tracked_item_state",
    });
    // Creating a reminder proves only the reminder it made.
    expect(
      verdict("set the new one. the old reminder is still active.", [
        reminderCreate,
      ]),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
  });

  const nothingToCancel =
    "couldn't find a stretch reminder, so there's nothing to cancel.";

  it("lets a failed call ground only what its not-found code or failed create shows", () => {
    // Live reply (memories, 2026-09-05, step-1788580970390-l9jjf4): an honest
    // report of a failed create.
    expect(
      verdict("The calendar hit a snag and didn't save the gym session yet.", [
        calendarCreateFailure,
      ]),
    ).toEqual({ verdict: "allow" });
    // A failed create says nothing about what else is on the calendar.
    expect(
      verdict(
        "the gym session didn't save, so there's nothing to delete on your calendar.",
        [calendarCreateFailure],
      ),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
    expect(verdict(nothingToCancel, [reminderMiss])).toEqual({
      verdict: "allow",
    });
    // The receipt carries the handler's code when the result data does not.
    expect(
      verdict(nothingToCancel, [
        { ...reminderMiss, data: { actionName: "OWNER_REMINDERS_CANCEL" } },
      ]),
    ).toEqual({ verdict: "allow" });
    // A miss does not show that an item will stay quiet.
    expect(
      verdict("couldn't find that reminder, so it won't go off at 6:02.", [
        reminderMiss,
      ]),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
    // An untagged tool's miss still says nothing about the reminder.
    expect(verdict(nothingToCancel, [triggerMiss])).toEqual({
      verdict: "reject",
      kind: "tracked_item_state",
    });
  });

  it("takes no other failure as showing that an item is absent", () => {
    // Live 2026-10-07 (step-1791354487154-12x6ni): the cancel matched several
    // reminders and failed; "Text jordan back" stayed active.
    for (const failure of [rejectedDelete, ambiguousCancel, createPreview]) {
      for (const reply of [nothingToCancel, "there's no such reminder."]) {
        expect(verdict(reply, [failure])).toEqual({
          verdict: "reject",
          kind: "tracked_item_state",
        });
      }
    }
    expect(
      verdict("there's nothing to delete, it's not on your calendar.", [
        calendarSeveralMatch,
      ]),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
  });

  it("checks an item-state claim beside a receipt-grounded completion", () => {
    // The evaluator's own sentence, bound to the create receipt it reports.
    const bound = (reply: string) =>
      evaluatePlannedReplyEgress({
        reply,
        actionResults: [triggerMiss, reminderCreate],
        actions,
        evaluator: {
          success: true,
          decision: "FINISH",
          thought: "",
          messageToUser: reply,
          raw: { messageToUser: reply },
          effectReceiptIds: ["receipt:lifeops.definition.create"],
        },
      });
    expect(bound("i set the reminder to call mom at 5.")).toEqual({
      verdict: "allow",
    });
    // The create receipt says nothing about the reminder the trigger store missed.
    expect(
      bound(
        "i set the reminder to call mom at 5. the electric bill one wasn't in the trigger store, so it won't go off.",
      ),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
  });

  it("allows the claim once the claimed family was read or cancelled", () => {
    expect(
      verdict("the electric bill reminder won't go off.", [reminderCancel]),
    ).toEqual({ verdict: "allow" });
    expect(
      verdict(
        "no electric bill event on your calendar, so there's nothing to move.",
        [calendarRead],
      ),
    ).toEqual({ verdict: "allow" });
  });
});
