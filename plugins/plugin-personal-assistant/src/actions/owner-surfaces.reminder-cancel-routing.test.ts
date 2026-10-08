/** A reminder retraction must reach the reminder cancel operation through real planner retrieval. */
import { type Action, promoteSubactionsToActions } from "@elizaos/core";
import { expect, it } from "vitest";
import { pageDelegateAction } from "../../../../packages/agent/src/actions/page-action-groups.ts";
import { triggerAction } from "../../../../packages/agent/src/actions/trigger.ts";
import { retrieveContextualPlannerActions } from "../../../plugin-assistant/src/services/message/action-surface.ts";
import { todoAction } from "../../../plugin-todos/src/actions/todo.ts";
import { personalAssistantPlugin } from "../plugin.ts";

// Stage 1 may choose only ["tasks"] and name no candidate action; bootstrap
// retrieval over this catalog must still expose the reminder cancel operation.
it.each([
  [
    "actually scratch that reminder",
    "cancel the reminder to call the dentist back that was just set",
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
