/**
 * Prompt weight of the tools a reminder or calendar turn hands the planner.
 * Restated enums and required lists, examples, and one description repeated
 * on every accepted alias spelling add characters the planner pays for each
 * turn. Budgets measure the serialized tool core builds for the planner. The
 * plan's required nullable `description` with its alert-body rule and the
 * explicit nativeProjection decision are handler-enforced, so they are
 * budgeted rather than trimmed.
 */
import {
  buildPlannerToolsFromActions,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { expect, it } from "vitest";
import { CALENDAR_DETAIL_ALIASES } from "../../plugin-calendar/src/calendar-action-schema.js";
import {
  calendarAction,
  calendarActionPromotionOptions,
} from "../src/actions/calendar.js";
import { TASK_CREATE_PLAN_PARAMETER } from "../src/actions/lib/task-create-plan-parameter.js";
import { UNDATED_TODO_EXTRACTION_GUIDANCE } from "../src/actions/lib/undated-todo-intent.js";
import { ownerAlarmsAction } from "../src/actions/owner-surfaces.js";

const actions = [
  ...promoteSubactionsToActions(calendarAction, calendarActionPromotionOptions),
  ...promoteSubactionsToActions(ownerAlarmsAction),
];

const BUDGETS = {
  CALENDAR: 14_600,
  CALENDAR_CREATE_EVENT: 5_200,
  CALENDAR_UPDATE_EVENT: 4_900,
  CALENDAR_DELETE_EVENT: 3_900,
  OWNER_ALARMS: 9_900,
  OWNER_ALARMS_CREATE: 9_800,
};

it.each(Object.entries(BUDGETS))(
  "keeps the %s planner tool within its prompt budget",
  (name, budget) => {
    const action = actions.find((candidate) => candidate.name === name);
    if (!action) throw new Error(`Missing ${name}`);
    const [tool] = buildPlannerToolsFromActions([action]);
    expect(JSON.stringify(tool).length).toBeLessThanOrEqual(budget);
  },
);

it("describes each calendar detail field once while every spelling stays accepted", () => {
  const properties =
    calendarAction.parameters?.find((parameter) => parameter.name === "details")
      ?.schema?.properties ?? {};
  for (const [canonical, aliases] of Object.entries(CALENDAR_DETAIL_ALIASES)) {
    const spellings = [canonical, ...aliases];
    for (const spelling of spellings)
      expect(properties[spelling], spelling).toBeDefined();
    const described = spellings.filter(
      (spelling) => properties[spelling]?.description,
    );
    expect(described.length, canonical).toBeLessThanOrEqual(1);
  }
});

it("keeps the handler-enforced plan contracts on the native createPlan tool", () => {
  const description = TASK_CREATE_PLAN_PARAMETER.description;
  expect(description).toContain(UNDATED_TODO_EXTRACTION_GUIDANCE);
  for (const rule of [
    "never grants permission to save or confirm a pending draft",
    "use null for an unknown destination",
    "do not omit the decision",
    "always include it for mode=create",
    "at most one, only for once",
    "never a reason to ask for a time",
    "only explicitly named clock times",
    "without invented clock slots",
  ])
    expect(description).toContain(rule);
});
