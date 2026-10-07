/** Exercises DISCOVER_ACTIONS fresh-catalog admission through the real candidate gates. */
import { type Action, AgentRuntime, type Memory } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import {
  collectFreshDiscoveryActions,
  collectV5PlannerCandidateActions,
} from "./action-surface";

function fixture() {
  const runtime = new AgentRuntime({
    character: { name: "Fresh discovery", bio: "Test" },
    logLevel: "fatal",
  });
  const unavailableGeneral = vi.fn(async () => false);
  const actions: Action[] = [
    {
      name: "GENERAL_READ",
      description: "Read general records",
      contexts: ["general"],
      validate: async () => true,
    },
    {
      name: "SETTINGS_UNAVAILABLE",
      description: "Change settings",
      contexts: ["settings"],
      validate: async () => false,
    },
    {
      name: "GENERAL_UNAVAILABLE",
      description: "Unavailable general operation",
      contexts: ["general"],
      validate: unavailableGeneral,
    },
    {
      name: "MEMORY_CREATE",
      description: "Save a durable fact",
      contexts: ["memory"],
      validate: async () => true,
    },
    {
      name: "OWNER_RECORD",
      description: "Owner record",
      contexts: ["general"],
      roleGate: { minRole: "OWNER" },
    },
    {
      name: "HIDDEN_RECORD",
      description: "Private record",
      contexts: ["general"],
      private: true,
    },
    {
      name: "LEDGER",
      description: "Ledger family",
      contexts: ["finance"],
      subActions: ["LEDGER_CREATE"],
    },
    {
      name: "LEDGER_CREATE",
      description: "Create a ledger entry",
      contexts: ["finance"],
    },
  ];
  runtime.actions.push(...actions);
  const warn = vi.spyOn(runtime.logger, "warn");
  const message: Memory = {
    entityId: "00000000-0000-0000-0000-000000000001",
    content: { text: "remember my favorite tea is gyokuro", channelType: "DM" },
  } as Memory;
  return {
    runtime,
    warn,
    unavailableGeneral,
    args: {
      runtime,
      message,
      state: { text: "", values: {}, data: {} },
      selectedContexts: ["general" as const],
      userRoles: ["USER" as const],
    },
  };
}

const explicitWarnings = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.filter(([, text]) =>
    String(text).startsWith("Explicit stage-1 candidate"),
  );

describe("DISCOVER_ACTIONS fresh catalog admission", () => {
  it("admits the full authorized catalog without explicit-candidate rejections or duplicate validation", async () => {
    const { args, warn, unavailableGeneral } = fixture();
    const admitted = await collectFreshDiscoveryActions({ ...args, names: [] });
    expect(admitted.map((action) => action.name).sort()).toEqual([
      "GENERAL_READ",
      "LEDGER",
      "LEDGER_CREATE",
      "MEMORY_CREATE",
    ]);
    expect(explicitWarnings(warn)).toEqual([]);
    expect(unavailableGeneral).toHaveBeenCalledTimes(1);
  });

  it("keeps explicit diagnostics for named planner requests", async () => {
    const { args, warn } = fixture();
    const admitted = await collectFreshDiscoveryActions({
      ...args,
      names: ["SETTINGS_UNAVAILABLE", "MEMORY_CREATE"],
    });
    expect(admitted.map((action) => action.name)).toContain("MEMORY_CREATE");
    expect(admitted.map((action) => action.name)).not.toContain(
      "SETTINGS_UNAVAILABLE",
    );
    const warnings = explicitWarnings(warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toMatchObject({
      action: "SETTINGS_UNAVAILABLE",
      candidate: "SETTINGS_UNAVAILABLE",
      gate: "validate-returned-false",
    });
  });

  it("admits the same actions the all-names explicit request admitted", async () => {
    const { args, warn } = fixture();
    const fresh = await collectFreshDiscoveryActions({ ...args, names: [] });
    expect(explicitWarnings(warn)).toEqual([]);
    const allNamesAsCandidates = await collectV5PlannerCandidateActions({
      ...args,
      candidateActions: args.runtime.actions.map((action) => action.name),
    });
    // The superseded request labelled every unavailable action an explicit
    // Stage-1 rejection; admission itself must not change.
    expect(explicitWarnings(warn).length).toBeGreaterThan(0);
    expect(fresh.map((action) => action.name).sort()).toEqual(
      allNamesAsCandidates.map((action) => action.name).sort(),
    );
  });

  it("still applies role gates to a fresh catalog refresh", async () => {
    const { args } = fixture();
    const admitted = await collectFreshDiscoveryActions({
      ...args,
      userRoles: ["OWNER"],
      names: [],
    });
    expect(admitted.map((action) => action.name)).toContain("OWNER_RECORD");
    expect(admitted.map((action) => action.name)).not.toContain(
      "HIDDEN_RECORD",
    );
  });
});
