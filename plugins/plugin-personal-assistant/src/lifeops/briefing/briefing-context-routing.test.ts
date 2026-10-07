/** A brief or rundown request reaches BRIEF through the registered briefing context and real planner retrieval. */
import {
  type Action,
  ContextRegistry,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { expect, it } from "vitest";
import { triggerAction } from "../../../../../packages/agent/src/actions/trigger.ts";
import { DEFAULT_CONTEXT_DEFINITIONS } from "../../../../plugin-assistant/src/runtime/default-contexts.ts";
import { retrieveContextualPlannerActions } from "../../../../plugin-assistant/src/services/message/action-surface.ts";
import { listAvailableContextsForRole } from "../../../../plugin-assistant/src/services/message/addressing.ts";
import { formatAvailableContextsForPrompt } from "../../../../plugin-assistant/src/services/message/context-catalog.ts";
import { calendarAction } from "../../../../plugin-calendar/src/actions/calendar.ts";
import { todoAction } from "../../../../plugin-todos/src/actions/todo.ts";
import { personalAssistantPlugin } from "../../plugin.ts";
import { BRIEFING_CONTEXT } from "./direct-routing.ts";

const actions: Action[] = [
  ...(personalAssistantPlugin.actions ?? []),
  ...promoteSubactionsToActions(calendarAction),
  ...promoteSubactionsToActions(triggerAction),
  todoAction,
];

// The registry as the runtime holds it after assistant and LifeOps init.
const contexts = new ContextRegistry(DEFAULT_CONTEXT_DEFINITIONS);
contexts.tryRegister(BRIEFING_CONTEXT);
const contextAliases = (context: string) => contexts.get(context)?.aliases;

// Live 2026-10-07 (step-1791354507358-m2hl61): "can i get the morning
// rundown" had no briefing context to choose, went to [calendar, todos], and
// the reply said "no calendar events. no todos." while an owner reminder was
// active. Once the catalog offers briefing, retrieval exposes the composer.
it("offers briefing to the owner's Stage 1 and exposes the composer under it", () => {
  const catalog = formatAvailableContextsForPrompt(
    listAvailableContextsForRole(contexts, "OWNER"),
  );
  expect(catalog).toContain(
    `- briefing: ${BRIEFING_CONTEXT.descriptionCompressed}`,
  );
  expect(
    listAvailableContextsForRole(contexts, "ADMIN").map(({ id }) => id),
  ).not.toContain("briefing");

  const retrieval = retrieveContextualPlannerActions({
    actions,
    query: "can i get the morning rundown",
    intents: ["give the owner's morning rundown"],
    contexts: ["briefing"],
    contextAliases,
    deferUnscopedBootstrap: true,
  });
  expect(retrieval.actions.map((action) => action.name)).toEqual([
    "BRIEF_COMPOSE_MORNING",
  ]);
});

// Live 2026-10-07 (step-1791366230750-rr2hxh): "give me the brief for today"
// reached Stage 1 as [general] with the intent "compile today's brief from
// notes, calendar and open reminders"; the planner never saw BRIEF. The
// briefing alias in that intent now adds the domain to planner exposure.
it("exposes BRIEF for a brief intent that Stage 1 left outside briefing", () => {
  const retrieval = retrieveContextualPlannerActions({
    actions,
    query: "give me the brief for today",
    intents: ["compile today's brief from notes, calendar and open reminders"],
    contexts: ["general", "calendar"],
    contextAliases,
    deferUnscopedBootstrap: true,
  });
  expect(retrieval.actions.map((action) => action.name)).toContain("BRIEF");
});
