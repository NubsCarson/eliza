/** A claim about one tracked item's state needs a same-family read or cancel in the same turn. */
import type { Action, ActionResult } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { evaluatePlannedReplyEgress } from "./egress-policy.ts";
import { trackedItemStateClaims } from "./side-effect-claims.ts";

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
  observedAt: "2026-01-01T10:00:00.000Z",
});
const receipt = (operation: string) => ({
  ...receiptBase(operation),
  outcome: "applied" as const,
  commit: {
    kind: "durable" as const,
    id: "commit-1",
    committedAt: "2026-01-01T10:00:00.000Z",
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
  text: "Multiple items match — which one?\n  - Water the plants\n  - Call the dentist",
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
const claimedFamilies = (reply: string) =>
  trackedItemStateClaims(reply).map((claim) => claim.family);

const triggerMissReply =
  "couldn't find that reminder in the store, so it won't go off at 6. nothing to flip.";
const unreadDraft =
  "all done. i couldn't find that laundry reminder in the store earlier, so it's not coming up at 6. nothing to cancel.";
const crossFamilyReply =
  "found no 'call the bank' reminder to cancel — it's not on your calendar and there's no matching entry in your todos. it might not have saved when i confirmed it.";
const livenessReply =
  "two left: the laundry one in 5 min (that one's still live), then the dentist callback. you cancelled the dentist one, so only the laundry reminder is left.";

describe("tracked-item state claims at egress", () => {
  it("names the families a claim is about", () => {
    expect(claimedFamilies(triggerMissReply)).toEqual(["reminders"]);
    expect(claimedFamilies(crossFamilyReply)).toEqual([
      "reminders",
      "calendar",
      "todos",
    ]);
    expect(claimedFamilies(livenessReply)).toEqual(["reminders"]);
    expect(
      claimedFamilies(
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
      "the app is still live at https://example.com/app",
    ]) {
      expect(claimedFamilies(reply)).toEqual([]);
    }
  });

  it("takes the family from the claim's own sentence", () => {
    // The calendar is named in another sentence, so the claim is not about it.
    const reply =
      "the stretch reminder won't go off now. next up on your calendar is the 3pm sync.";
    expect(claimedFamilies(reply)).toEqual(["reminders"]);
    expect(verdict(reply, [reminderCancel])).toEqual({ verdict: "allow" });
    // A claim whose sentence names no family keeps the nearest one.
    expect(
      claimedFamilies(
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
    // An honest report of a failed create.
    expect(
      verdict("The calendar returned an error and didn't save the lunch yet.", [
        calendarCreateFailure,
      ]),
    ).toEqual({ verdict: "allow" });
    // A failed create says nothing about what else is on the calendar.
    expect(
      verdict(
        "the lunch didn't save, so there's nothing to delete on your calendar.",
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
      verdict("couldn't find that reminder, so it won't go off at 6.", [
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
        "i set the reminder to call mom at 5. the laundry one wasn't in the trigger store, so it won't go off.",
      ),
    ).toEqual({ verdict: "reject", kind: "tracked_item_state" });
  });

  it("allows the claim once the claimed family was read or cancelled", () => {
    expect(
      verdict("the laundry reminder won't go off.", [reminderCancel]),
    ).toEqual({ verdict: "allow" });
    expect(
      verdict(
        "no laundry event on your calendar, so there's nothing to move.",
        [calendarRead],
      ),
    ).toEqual({ verdict: "allow" });
  });
});
