/** A reminder retraction must reach the reminder cancel operation through real planner retrieval. */
import { type Action, promoteSubactionsToActions } from "@elizaos/core";
import { expect, it } from "vitest";
import { pageDelegateAction } from "../../../../packages/agent/src/actions/page-action-groups.ts";
import { triggerAction } from "../../../../packages/agent/src/actions/trigger.ts";
import { retrieveContextualPlannerActions } from "../../../plugin-assistant/src/services/message/action-surface.ts";
import { todoAction } from "../../../plugin-todos/src/actions/todo.ts";
import { personalAssistantPlugin } from "../plugin.ts";

// Live battery 2026-10-07 P5c2 (step-1791354435913-m3dya4): Stage 1 chose
// contexts ["tasks"] and named no candidate action. Bootstrap retrieval over
// this catalog exposed TRIGGER, OWNER_ALARMS/ROUTINES/TODOS and others, but no
// OWNER_REMINDERS operation, so the planner toggled a nonexistent trigger.
it.each([
  [
    "actually scratch that reminder",
    "cancel the reminder to text jordan back that was just set",
  ],
  ["never mind that reminder", "cancel the reminder that was just set"],
])("exposes OWNER_REMINDERS_CANCEL for %j", (query, intent) => {
  const actions: Action[] = [
    ...(personalAssistantPlugin.actions ?? []),
    ...promoteSubactionsToActions(triggerAction),
    todoAction,
    pageDelegateAction,
  ];
  const retrieval = retrieveContextualPlannerActions({
    actions,
    query,
    intents: [intent],
    contexts: ["tasks"],
    deferUnscopedBootstrap: true,
  });
  expect(retrieval.actions.map((action) => action.name)).toContain(
    "OWNER_REMINDERS_CANCEL",
  );
});
