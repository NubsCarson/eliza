/** Default context aliases name domains for intent inference without remapping declared ids. */
import type { IAgentRuntime, Memory } from "@elizaos/core";
import {
  ContextRegistry,
  normalizeContextList,
  promoteSubactionsToActions,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { ownerRemindersAction } from "../../../plugin-personal-assistant/src/actions/owner-surfaces";
import { scheduledTaskAction } from "../../../plugin-personal-assistant/src/actions/scheduled-task";
import { formatAvailableContextsForPrompt } from "../services/message/context-catalog";
import { createPlannerToolDiscoveryAction } from "../services/message/tool-discovery";
import { DEFAULT_CONTEXT_DEFINITIONS } from "./default-contexts";

const actions = [
  ...promoteSubactionsToActions(ownerRemindersAction),
  ...promoteSubactionsToActions(scheduledTaskAction),
];
const registry = new ContextRegistry([...DEFAULT_CONTEXT_DEFINITIONS]);

describe("default context aliases", () => {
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
          parameters: { query: "cancel that one", contexts },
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
});
