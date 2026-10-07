/** Discovery scope for routing tiers and redundant loads of exposed tools. */

import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { promoteSubactionsToActions } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { memoryAction } from "../../actions/memories.ts";
import { createPlannerToolDiscoveryAction } from "./tool-discovery.ts";

const runtime = {} as IAgentRuntime;
const message = {
  content: { text: "oh btw my favorite tea is gyokuro, dont forget that" },
} as Memory;

// Live 2026-10-07 (step-1791342489824-0iu4xo): the general-tagged create
// tools a contexts=['general'] search loaded instead of MEMORY_CREATE.
const generalCreates: Action[] = [
  ["OWNER_REMINDERS_CREATE", "Create a reminder for the owner"],
  ["OWNER_TODOS_CREATE", "Create a todo for the owner"],
  ["OWNER_GOALS_CREATE", "Create a goal for the owner"],
  ["NOTES_CREATE", "Create and save a note"],
].map(([name, description]) => ({
  name,
  description,
  contexts: ["general", "tasks"],
}));
const memoryOperations = [...promoteSubactionsToActions(memoryAction)];
const catalog = [...generalCreates, ...memoryOperations];

function discoveryFor(exposed?: string[]) {
  const loads: string[][] = [];
  const discovery = createPlannerToolDiscoveryAction(
    catalog,
    (actions) => {
      loads.push(actions.map((action) => action.name));
      for (const action of actions)
        if (exposed && !exposed.includes(action.name))
          exposed.push(action.name);
    },
    async () => catalog,
    exposed ? { exposedToolNames: () => [...exposed] } : undefined,
  );
  const call = (parameters: Record<string, unknown>) =>
    discovery.handler?.(runtime, message, undefined, { parameters });
  return { discovery, call, loads };
}

describe("discovery scope ignores routing tiers", () => {
  it.each([["general"], ["simple"], ["General"]])(
    "searches a %s-only scope like an omitted one",
    async (tier) => {
      const { call } = discoveryFor();
      const query = "save durable fact remember favorite tea";
      const scoped = await call({ mode: "load", query, contexts: [tier] });
      const omitted = await call({ mode: "load", query });
      expect(scoped?.success).toBe(true);
      expect(scoped?.data?.loadedTools).toContain("MEMORY_CREATE");
      expect(scoped?.data?.loadedTools).toEqual(omitted?.data?.loadedTools);
    },
  );

  it("keeps a real domain beside a tier as the scope", async () => {
    const { call } = discoveryFor();
    const result = await call({
      query: "create",
      contexts: ["general", "memory"],
    });
    const loaded = result?.data?.loadedTools as string[];
    expect(loaded.length).toBeGreaterThan(0);
    expect(
      loaded.every((name) => memoryOperations.some((a) => a.name === name)),
    ).toBe(true);
  });

  it("ranks the current task across domains for a tier-only context load", async () => {
    const { call } = discoveryFor();
    const result = await call({ contexts: ["general"] });
    const loaded = result?.data?.loadedTools as string[];
    expect(loaded.length).toBeGreaterThan(0);
    expect(
      loaded.every((name) => memoryOperations.some((a) => a.name === name)),
    ).toBe(true);
  });

  it("still lists a tier's own members for a query-less describe", async () => {
    const { call, loads } = discoveryFor();
    const result = await call({ mode: "describe", contexts: ["general"] });
    const described = ((result?.data?.catalog ?? []) as { name: string }[]).map(
      (entry) => entry.name,
    );
    expect(described.sort()).toEqual(
      generalCreates.map((action) => action.name).sort(),
    );
    expect(loads).toEqual([]);
  });
});

describe("loading tools that are already exposed", () => {
  it("advertises that tools in the request are already loaded", () => {
    const { discovery } = discoveryFor([]);
    expect(discovery.description).toContain(
      "Tools already in this request's tool list are loaded with complete schemas: call them directly",
    );
  });

  it("reports an exposed tool as already loaded without dropping admission or loading", async () => {
    const exposed = ["DISCOVER_ACTIONS", "NOTES_CREATE", "REPLY"];
    const { call, loads } = discoveryFor(exposed);
    const result = await call({ mode: "load", names: ["NOTES_CREATE"] });
    expect(result).toMatchObject({
      success: true,
      transcriptVisibility: "internal",
      modelReplyRequired: true,
      data: {
        readOnlyOperation: true,
        alreadyLoadedTools: ["NOTES_CREATE"],
        loadedOperationCount: 0,
        loadedTools: [],
      },
    });
    expect(result?.text).toContain("Already loaded: NOTES_CREATE is");
    expect(result?.text).toContain("Call it directly");
    // The host still sees the request (routing contexts, direct names).
    expect(loads).toEqual([["NOTES_CREATE"]]);
    expect(exposed).toEqual(["DISCOVER_ACTIONS", "NOTES_CREATE", "REPLY"]);
  });

  it.each([
    [["MEMORY_CREATE"], ["MEMORY_CREATE"]],
    [
      ["NOTES_CREATE", "MEMORY_CREATE"],
      ["NOTES_CREATE", "MEMORY_CREATE"],
    ],
  ])("loads normally when %j adds a tool", async (names, loadedTools) => {
    const exposed = ["DISCOVER_ACTIONS", "NOTES_CREATE"];
    const { call } = discoveryFor(exposed);
    const result = await call({ names });
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Named tools enabled");
    expect(result?.data?.loadedTools).toEqual(loadedTools);
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
    expect(exposed).toContain("MEMORY_CREATE");
  });

  it("keeps a revoked exposed tool a refused load", async () => {
    const exposed = ["DISCOVER_ACTIONS", "REVOKED_TOOL"];
    const { call } = discoveryFor(exposed);
    const result = await call({ names: ["REVOKED_TOOL"] });
    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({ coachingFailure: true });
  });

  it("keeps the legacy result for hosts that do not report their surface", async () => {
    const { call } = discoveryFor();
    const result = await call({ names: ["NOTES_CREATE"] });
    expect(result?.text).toContain("Named tools enabled");
    expect(result?.data?.loadedTools).toEqual(["NOTES_CREATE"]);
  });
});
