/** Default context aliases name domains for intent inference without remapping declared ids. */
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import {
  ContextRegistry,
  normalizeContextList,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  ownerAlarmsAction,
  ownerRemindersAction,
} from "../../../plugin-personal-assistant/src/actions/owner-surfaces";
import { scheduledTaskAction } from "../../../plugin-personal-assistant/src/actions/scheduled-task";
import { retrieveContextualPlannerActions } from "../services/message/action-surface";
import { formatAvailableContextsForPrompt } from "../services/message/context-catalog";
import { createPlannerToolDiscoveryAction } from "../services/message/tool-discovery";
import { DEFAULT_CONTEXT_DEFINITIONS } from "./default-contexts";

const calendarAction: Action = {
  name: "CALENDAR",
  description: "Search, create, update or delete calendar events.",
  contexts: ["calendar"],
  parameters: [
    {
      name: "action",
      required: true,
      schema: {
        type: "string",
        enum: ["search_events", "create_event", "update_event", "delete_event"],
      },
    },
  ],
};
const actions = [
  ...promoteSubactionsToActions(ownerRemindersAction),
  ...promoteSubactionsToActions(ownerAlarmsAction),
  ...promoteSubactionsToActions(scheduledTaskAction),
  ...promoteSubactionsToActions(calendarAction),
];
const registry = new ContextRegistry([...DEFAULT_CONTEXT_DEFINITIONS]);
const aliases = (context: string) => registry.get(context)?.aliases;

function bootstrap(query: string, intents: string[]): string[] {
  return retrieveContextualPlannerActions({
    actions,
    deferUnscopedBootstrap: true,
    query,
    intents,
    contexts: ["general"],
    contextAliases: aliases,
  }).actions.map((action) => action.name);
}

describe("default context aliases", () => {
  // Live 2026-10-07 (stage-1 routing lane, M2): Stage 1 routed the cancel to
  // ['general'] with the intent below. No registered domain phrase matched,
  // so the deferred bootstrap loaded nothing and the planner paid an empty
  // DISCOVER_ACTIONS round before it found the reminder operations.
  it("loads the reminder operations for the captured cancel", () => {
    expect(
      bootstrap("nah never mind, cancel the stretch one", [
        "cancel the stretch reminder",
      ]),
    ).toEqual([
      "OWNER_REMINDERS_CANCEL",
      "OWNER_REMINDERS_DELETE",
      "OWNER_REMINDERS_SKIP",
    ]);
  });

  it.each([
    ["kill the 7am one", "cancel the 7am alarm", "OWNER_ALARMS_DELETE"],
    [
      "drop the dentist thing",
      "delete the dentist appointment",
      "CALENDAR_DELETE_EVENT",
    ],
    ["what's on tmrw", "list tomorrow's events", "CALENDAR_SEARCH_EVENTS"],
  ])("routes %j by its intent's domain word", (query, intent, expected) => {
    expect(bootstrap(query, [intent])).toContain(expected);
  });

  it("keeps the reminders id an action declares instead of remapping it", async () => {
    expect(registry.get("reminders")).toBeUndefined();
    expect(registry.get("tasks")?.aliases).toContain("reminders");
    expect(normalizeContextList(["reminders"])).toEqual(["reminders"]);
    const discovery = createPlannerToolDiscoveryAction(
      actions,
      () => {},
      async () => actions,
    );
    const runtime = { contexts: registry } as unknown as IAgentRuntime;
    const load = async (contexts: string[]) =>
      (
        await discovery.handler?.(runtime, {} as Memory, undefined, {
          parameters: { query: "cancel the stretch one", contexts },
        })
      )?.data?.loadedTools as string[];
    // SCHEDULED_TASKS declares `reminders`; OWNER_REMINDERS does not.
    const declared = await load(["reminders"]);
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.every((name) => name.startsWith("SCHEDULED_TASKS"))).toBe(
      true,
    );
    // An alias no action declares resolves to its domain.
    expect(await load(["reminder"])).toContain("OWNER_REMINDERS_CANCEL");
  });

  it("does not change the rendered Stage-1 catalog", () => {
    expect(formatAvailableContextsForPrompt(DEFAULT_CONTEXT_DEFINITIONS)).toBe(
      formatAvailableContextsForPrompt(
        DEFAULT_CONTEXT_DEFINITIONS.map(
          ({ aliases: _aliases, ...rest }) => rest,
        ),
      ),
    );
  });

  it("adds no memory aliases", () => {
    expect(registry.get("memory")?.aliases).toBeUndefined();
  });
});
