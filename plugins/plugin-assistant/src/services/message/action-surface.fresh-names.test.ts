/** An exact-name discovery load admits only the named operations, with every gate. */
import {
  type Action,
  AgentRuntime,
  type Memory,
  promoteSubactionsToActions,
  registerDirectActionRoutingRule,
} from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import { createOwnerReminderDirectRoutingRule } from "../../../../plugin-personal-assistant/src/lifeops/reminders/direct-routing";
import { collectFreshDiscoveryActions } from "./action-surface";

function catalog(options: { revoked?: string } = {}) {
  const runtime = new AgentRuntime({
    character: { name: "Routing", bio: [] },
    logLevel: "fatal",
  });
  const validated: string[] = [];
  const gate = (action: Action): Action => ({
    ...action,
    validate: vi.fn(async () => {
      validated.push(action.name);
      return action.name !== options.revoked;
    }),
  });
  const operation = [
    {
      name: "action",
      description: "Operation",
      required: true,
      schema: { type: "string", enum: ["create", "list", "update"] },
    },
  ];
  const owner: Action = {
    name: "OWNER_REMINDERS",
    description: "Owner reminders",
    contexts: ["tasks"],
    roleGate: { minRole: "OWNER" },
    tags: createOwnerReminderDirectRoutingRule().requiredActionTags.slice(),
    parameters: operation,
    handler: async () => ({ success: true }),
  };
  const trigger: Action = {
    name: "TRIGGER",
    description: "Generic automation",
    contexts: ["tasks", "automation"],
    parameters: operation,
    handler: async () => ({ success: true }),
  };
  // Live 2026-10-07: a names load re-checked about 225 registered actions.
  const unrelated: Action[] = Array.from({ length: 200 }, (_, index) => ({
    name: `UNRELATED_${index}`,
    description: "Unrelated operation",
    contexts: ["tasks"],
    handler: async () => ({ success: true }),
  }));
  runtime.actions = [
    ...promoteSubactionsToActions(owner),
    ...promoteSubactionsToActions(trigger),
    ...unrelated,
  ].map(gate);
  registerDirectActionRoutingRule(
    runtime,
    createOwnerReminderDirectRoutingRule(),
  );
  const load = async (names: string[], text = "check my automations") =>
    (
      await collectFreshDiscoveryActions({
        runtime,
        message: { content: { text, channelType: "DM" } } as Memory,
        state: { text: "", values: {}, data: {} },
        selectedContexts: ["tasks"],
        userRoles: ["OWNER"],
        names,
      })
    ).map((action) => action.name);
  return { load, validated };
}

describe("exact-name discovery admission", () => {
  it("validates only the named operation", async () => {
    const { load, validated } = catalog();
    expect(await load(["TRIGGER_UPDATE"])).toEqual(["TRIGGER_UPDATE"]);
    expect(validated).toEqual(["TRIGGER_UPDATE"]);
  });

  it("admits a named family with its children", async () => {
    const { load, validated } = catalog();
    const admitted = await load(["TRIGGER"]);
    expect(admitted).toEqual(
      expect.arrayContaining(["TRIGGER", "TRIGGER_CREATE", "TRIGGER_UPDATE"]),
    );
    expect(validated.some((name) => name.startsWith("UNRELATED_"))).toBe(false);
  });

  it("still refuses a revoked named tool", async () => {
    const { load } = catalog({ revoked: "TRIGGER_UPDATE" });
    expect(await load(["TRIGGER_UPDATE"])).toEqual([]);
  });

  it("keeps an owner route's replacement of the generic create", async () => {
    const { load } = catalog();
    const reminder = "Remind me here to stretch my shoulders in two minutes.";
    expect(await load(["TRIGGER_CREATE"], reminder)).not.toContain(
      "TRIGGER_CREATE",
    );
    expect(await load(["TRIGGER_UPDATE"], reminder)).toContain(
      "TRIGGER_UPDATE",
    );
    expect(await load(["TRIGGER_CREATE"])).toContain("TRIGGER_CREATE");
  });
});
