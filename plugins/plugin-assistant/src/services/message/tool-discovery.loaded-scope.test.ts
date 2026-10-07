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

// Live 2026-10-07 (step-1791393701819-vx66yx): after a web-app build request,
// the owner's follow-up "yeah do it" carried the resolved intent below. The
// planner held web reads only, called DISCOVER_ACTIONS {} and got the same
// three tools back as "Selected matching tools enabled", then told the owner
// no deploy action existed while TASKS was authorized.
describe("current-task search that matches only exposed tools", () => {
  const followUp = { content: { text: "yeah do it" } } as Memory;
  const buildIntent =
    "Build a web app page explaining the thoughts/analysis on the eliza-plugin-homonym plugin (3 word guesses, x402 $0.01 base usdc micro-payments, triple-homonym detection, evm agent spend-cap edge case, 0 stars single-author) and deploy it as a live page, then return the shipped URL";
  const liveCatalog: Action[] = [
    {
      name: "TASKS",
      description:
        "Delegate coding work to coding sub-agents. Also the path for a web app/page/site the user wants built and hosted with a live link.",
      routingHint:
        "building a web app/page/site the user wants hosted at a live link -> TASKS action=create",
      contexts: ["code", "automation", "agent_internal", "connectors"],
    },
    {
      name: "WEB_FETCH",
      description: "Fetch a web page by URL and return its readable text.",
      contexts: ["code", "terminal", "automation", "web"],
    },
    {
      name: "WEB_SEARCH",
      description: "Search the web for current pages and results.",
      contexts: ["code", "terminal", "automation", "web"],
    },
    {
      name: "ATTACHMENT",
      description: "Read an attachment or linked web page from this chat.",
      contexts: ["general", "files", "media", "messaging", "documents", "web"],
    },
    {
      name: "TERMINAL_SHELL",
      description: "Run one explicit shell command in the terminal view.",
      contexts: ["terminal", "code", "files", "admin"],
    },
  ];
  const livePlannerTools = [
    "ATTACHMENT",
    "DISCOVER_ACTIONS",
    "IGNORE",
    "REPLY",
    "STOP",
    "TERMINAL_SHELL",
    "WEB_FETCH",
    "WEB_SEARCH",
    "RESTORE_CONTEXT",
  ];

  function liveDiscovery(exposed: string[], catalogIndex = true) {
    const discovery = createPlannerToolDiscoveryAction(
      liveCatalog,
      (actions) => {
        for (const action of actions)
          if (!exposed.includes(action.name)) exposed.push(action.name);
      },
      async () => liveCatalog,
      {
        catalogIndex,
        deferNameIndex: true,
        taskIntents: [buildIntent],
        exposedToolNames: () => [...exposed],
      },
    );
    return (parameters: Record<string, unknown>) =>
      discovery.handler?.(runtime, followUp, undefined, { parameters });
  }

  it("reports the no-op and returns the index that names TASKS", async () => {
    const exposed = [...livePlannerTools];
    const call = liveDiscovery(exposed);
    const result = await call({});
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Nothing new loaded");
    expect(result?.text).not.toContain("Selected matching tools enabled");
    expect(result?.data).not.toHaveProperty("completeMatches");
    expect(result?.data).toMatchObject({ loadedOperationCount: 0 });
    expect(result?.data?.loadedTools).toEqual([]);
    expect(result?.data?.alreadyLoadedTools).toEqual(
      expect.arrayContaining(["ATTACHMENT", "WEB_FETCH", "WEB_SEARCH"]),
    );
    expect(result?.data?.alreadyLoadedTools).toHaveLength(3);
    expect(result?.data?.catalog).toContainEqual(
      expect.objectContaining({
        name: "TASKS",
        routingHint: expect.stringContaining("live link"),
      }),
    );
    expect(exposed).toEqual(livePlannerTools);
    // The named family then loads through the ordinary exact-name path.
    const load = await call({ names: ["TASKS"] });
    expect(load?.data?.loadedTools).toEqual(["TASKS"]);
    expect(exposed).toContain("TASKS");
  });

  it("points a host without the index at the complete catalog read", async () => {
    const result = await liveDiscovery([...livePlannerTools], false)({});
    expect(result?.text).toContain("mode=describe,names=[]");
    expect(result?.data).not.toHaveProperty("catalog");
    expect(result?.data?.loadedTools).toEqual([]);
  });

  it("still enables a task match the planner did not hold", async () => {
    const exposed = livePlannerTools.filter((name) => name !== "WEB_FETCH");
    const result = await liveDiscovery(exposed)({});
    expect(result?.text).toContain("Selected matching tools enabled");
    expect(result?.data?.loadedTools).toContain("WEB_FETCH");
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
  });

  it("keeps an explicit planner query's result unchanged", async () => {
    const result = await liveDiscovery([...livePlannerTools])({
      query: "fetch a web page",
    });
    expect(result?.text).toContain("Selected matching tools enabled");
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
  });
});
