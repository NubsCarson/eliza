/** Discovery scope for routing tiers and redundant loads of exposed tools. */

import type { Action, Memory } from "@elizaos/core";
import { promoteSubactionsToActions } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import {
  calendarAction,
  calendarActionPromotionOptions,
} from "../../../../plugin-personal-assistant/src/actions/calendar.ts";
import {
  ownerAlarmsAction,
  ownerRemindersAction,
  ownerRemindersPromotionOptions,
  ownerRoutinesAction,
  ownerTodosAction,
} from "../../../../plugin-personal-assistant/src/actions/owner-surfaces.ts";
import { scheduledTaskAction } from "../../../../plugin-personal-assistant/src/actions/scheduled-task.ts";
import { memoryAction } from "../../actions/memories.ts";
import { discoveryHarness } from "../__tests__/discovery-harness.ts";
import { retrieveContextualPlannerActions } from "./action-surface.ts";

const message = {
  content: { text: "oh btw my favorite tea is gyokuro, dont forget that" },
} as Memory;

// General-tagged create tools that compete with MEMORY_CREATE under a tier scope.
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

describe("discovery scope ignores routing tiers", () => {
  it.each([["general"], ["simple"], ["General"]])(
    "searches a %s-only scope like an omitted one",
    async (tier) => {
      const { call } = discoveryHarness(catalog, message);
      const query = "save durable fact remember favorite tea";
      const scoped = await call({ mode: "load", query, contexts: [tier] });
      const omitted = await call({ mode: "load", query });
      expect(scoped?.success).toBe(true);
      expect(scoped?.data?.loadedTools).toContain("MEMORY_CREATE");
      expect(scoped?.data?.loadedTools).toEqual(omitted?.data?.loadedTools);
    },
  );

  it("keeps a real domain beside a tier as the scope", async () => {
    const { call } = discoveryHarness(catalog, message);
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
    const { call } = discoveryHarness(catalog, message);
    const result = await call({ contexts: ["general"] });
    const loaded = result?.data?.loadedTools as string[];
    expect(loaded.length).toBeGreaterThan(0);
    expect(
      loaded.every((name) => memoryOperations.some((a) => a.name === name)),
    ).toBe(true);
  });

  it("still lists a tier's own members for a query-less describe", async () => {
    const { call, loads } = discoveryHarness(catalog, message);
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
    expect(discoveryHarness(catalog, message).discovery.description).toContain(
      "Tools already in this request's tool list are loaded",
    );
  });

  it("reports an exposed tool as already loaded without dropping admission or loading", async () => {
    const exposed = ["DISCOVER_ACTIONS", "NOTES_CREATE", "REPLY"];
    const { call, loads } = discoveryHarness(catalog, message, { exposed });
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
    expect(result?.text).toContain("Already loaded: NOTES_CREATE");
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
    const { call } = discoveryHarness(catalog, message, { exposed });
    const result = await call({ names });
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(loadedTools);
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
    expect(exposed).toContain("MEMORY_CREATE");
  });

  it("keeps a revoked exposed tool a refused load", async () => {
    const { call } = discoveryHarness(catalog, message, {
      exposed: ["DISCOVER_ACTIONS", "REVOKED_TOOL"],
    });
    const result = await call({ names: ["REVOKED_TOOL"] });
    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({ coachingFailure: true });
  });

  it("keeps the legacy result for hosts that do not report their surface", async () => {
    const { call } = discoveryHarness(catalog, message);
    const result = await call({ names: ["NOTES_CREATE"] });
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(["NOTES_CREATE"]);
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
  });
});

// The follow-up carries no task words, so the Stage-1 intent ranks the search;
// a domain word in it must not hide the tool that owns the build.
describe("current-task search for a web page build", () => {
  const followUp = { content: { text: "go ahead" } } as Memory;
  const buildIntent =
    "Build a web page explaining the plugin and deploy it as a live page, then return the URL";
  const buildCatalog: Action[] = [
    {
      name: "TASKS",
      description:
        "Delegate coding work; build and host a web page with a live link.",
      routingHint: "a web page hosted at a live link -> TASKS",
      contexts: ["code", "automation", "agent_internal", "connectors"],
    },
    {
      name: "SHELL",
      description: "Run shell commands.",
      contexts: ["code", "terminal", "automation"],
    },
    {
      name: "WEB_FETCH",
      description: "Fetch a web page.",
      contexts: ["code", "terminal", "automation", "web"],
    },
    {
      name: "WEB_SEARCH",
      description: "Search the web.",
      contexts: ["code", "terminal", "automation", "web"],
    },
    {
      name: "ATTACHMENT",
      description: "Read an attachment or linked web page.",
      contexts: ["general", "files", "media", "messaging", "documents", "web"],
    },
    {
      name: "TERMINAL_SHELL",
      description: "Run one shell command in the terminal view.",
      contexts: ["terminal", "code", "files", "admin"],
    },
  ];
  const heldTools = [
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
  const everyTool = [
    ...heldTools,
    ...buildCatalog
      .map((action) => action.name)
      .filter((name) => !heldTools.includes(name)),
  ];
  const buildOptions = {
    catalogIndex: true,
    deferNameIndex: true,
    taskIntents: [buildIntent],
  };
  const buildDiscovery = (exposed: string[]) =>
    discoveryHarness(buildCatalog, followUp, { ...buildOptions, exposed }).call;

  it("keeps the build owner and coding tools eligible beside the web reads", async () => {
    const exposed = [...heldTools];
    const result = await buildDiscovery(exposed)({});
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(
      expect.arrayContaining(["TASKS", "SHELL"]),
    );
    expect(exposed).toEqual(expect.arrayContaining(["TASKS", "SHELL"]));
  });

  it("does not scope a direct build request to the web by its wording", async () => {
    const result = await discoveryHarness(
      buildCatalog,
      {
        content: {
          text: "build a web page explaining the plugin and deploy it",
        },
      } as Memory,
      {
        ...buildOptions,
        taskIntents: [
          "Build a web page explaining the plugin and deploy it as a live page",
        ],
        exposed: [...heldTools],
      },
    ).call({});
    expect(result?.data).not.toHaveProperty("inferredContexts");
    expect(result?.data?.loadedTools).toContain("TASKS");
  });

  it("reports the no-op and returns the index when every match is loaded", async () => {
    const exposed = [...everyTool];
    const result = await buildDiscovery(exposed)({});
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Nothing new loaded");
    expect(result?.data).not.toHaveProperty("completeMatches");
    expect(result?.data).toMatchObject({ loadedOperationCount: 0 });
    expect(result?.data?.loadedTools).toEqual([]);
    expect(result?.data?.alreadyLoadedTools).toEqual(
      expect.arrayContaining(["TASKS", "WEB_FETCH", "WEB_SEARCH"]),
    );
    expect(result?.data?.catalog).toContainEqual(
      expect.objectContaining({
        name: "TASKS",
        routingHint: expect.stringContaining("live link"),
      }),
    );
    expect(exposed).toEqual(everyTool);
  });

  it("points a host without the index at the complete catalog read", async () => {
    const result = await discoveryHarness(buildCatalog, followUp, {
      ...buildOptions,
      catalogIndex: false,
      exposed: [...everyTool],
    }).call({});
    expect(result?.text).toContain("mode=describe,names=[]");
    expect(result?.data).not.toHaveProperty("catalog");
    expect(result?.data?.loadedTools).toEqual([]);
  });

  it("still enables a task match the planner did not hold", async () => {
    const exposed = everyTool.filter((name) => name !== "WEB_FETCH");
    const result = await buildDiscovery(exposed)({});
    expect(result?.data?.loadedTools).toContain("WEB_FETCH");
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
  });

  // A planner query naming a domain whose members the planner already holds.
  const plannerQuery =
    "build deploy publish static web app page to example.test apps path";

  it("searches past a query-named domain whose scope holds only loaded tools", async () => {
    const exposed = [...heldTools];
    const result = await buildDiscovery(exposed)({ query: plannerQuery });
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual(
      expect.arrayContaining(["TASKS", "SHELL", "WEB_FETCH"]),
    );
    expect(exposed).toContain("TASKS");
  });

  // The scope answers the query while it still adds a tool: the same query
  // from a planner without WEB_FETCH loads the web reads and nothing else.
  it.each([[plannerQuery], ["fetch a web page"]])(
    "keeps the planner query %j scoped to the domain it names while the scope adds a tool",
    async (query) => {
      const exposed = heldTools.filter((name) => name !== "WEB_FETCH");
      const result = await buildDiscovery(exposed)({ query });
      expect(result?.data?.inferredContexts).toEqual(["web"]);
      const loaded = result?.data?.loadedTools as string[];
      expect(loaded).toContain("WEB_FETCH");
      for (const name of loaded)
        expect(
          buildCatalog.find((action) => action.name === name)?.contexts,
        ).toContain("web");
      expect(exposed).not.toContain("TASKS");
      expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
    },
  );

  it("keeps the scope for a host that does not report its tool list", async () => {
    const result = await discoveryHarness(buildCatalog, followUp).call({
      query: plannerQuery,
    });
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual([
      "WEB_FETCH",
      "ATTACHMENT",
      "WEB_SEARCH",
    ]);
  });

  it("describes past the scope the same way without loading", async () => {
    const exposed = [...heldTools];
    const result = await buildDiscovery(exposed)({
      mode: "describe",
      query: plannerQuery,
    });
    const described = ((result?.data?.catalog ?? []) as { name: string }[]).map(
      (entry) => entry.name,
    );
    expect(described).toEqual(expect.arrayContaining(["TASKS", "WEB_FETCH"]));
    expect(exposed).toEqual(heldTools);
  });

  it("narrows a planner query to the domain operation it requests", async () => {
    const result = await buildDiscovery([...heldTools])({
      query: "search the web for the plugin",
    });
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual(["WEB_SEARCH"]);
  });

  it("keeps an explicit contexts argument as a hard scope over loaded tools", async () => {
    const exposed = [...heldTools];
    const result = await buildDiscovery(exposed)({
      query: plannerQuery,
      contexts: ["web"],
    });
    expect(result?.data).not.toHaveProperty("inferredContexts");
    expect(result?.data?.loadedTools).toEqual([
      "WEB_FETCH",
      "ATTACHMENT",
      "WEB_SEARCH",
    ]);
    expect(exposed).not.toContain("TASKS");
  });

  // The search past the scope: retrieval over the whole catalog with the
  // query's domain passed as queryContexts.
  it("adds a query-named domain's members beside the ranked operation in retrieval", () => {
    const pageCreate: Action = {
      name: "PAGE_CREATE",
      description: "Create a document page",
      contexts: ["documents"],
    };
    const names = (query: string, queryContexts?: string[]) =>
      retrieveContextualPlannerActions({
        actions: [...buildCatalog, pageCreate],
        query,
        queryContexts,
        explicitDiscovery: true,
      }).actions.map((action) => action.name);
    // No web operation is requested: the domain adds its members, it does
    // not replace the operation the query ranks.
    expect(names("create a web page listing")).toEqual(["PAGE_CREATE"]);
    expect(names("create a web page listing", ["web"])).toEqual(
      expect.arrayContaining(["PAGE_CREATE", "WEB_FETCH", "WEB_SEARCH"]),
    );
    // A requested web operation narrows to it.
    expect(names("search the web for the plugin", ["web"])).toEqual([
      "WEB_SEARCH",
    ]);
  });

  it("leaves the initial routing bootstrap narrowed to the inferred domain", () => {
    for (const bootstrap of [
      { deferUnscopedBootstrap: true },
      {
        selectedActions: buildCatalog.filter(
          (action) => action.name === "TERMINAL_SHELL",
        ),
      },
    ]) {
      const names = retrieveContextualPlannerActions({
        actions: buildCatalog,
        query: buildIntent,
        intents: [buildIntent],
        contexts: ["general"],
        ...bootstrap,
      }).actions.map((action) => action.name);
      expect(names).not.toContain("TASKS");
      expect(names).toContain("WEB_FETCH");
    }
  });
});

// A domain word in a planner query narrows to the family that owns the read;
// it does not add every other owner family.
describe("planner query naming a domain among the owner families", () => {
  const ownerCatalog: Action[] = [
    ...promoteSubactionsToActions(
      calendarAction,
      calendarActionPromotionOptions,
    ),
    ...promoteSubactionsToActions(
      ownerRemindersAction,
      ownerRemindersPromotionOptions,
    ),
    ...promoteSubactionsToActions(ownerAlarmsAction),
    ...promoteSubactionsToActions(ownerTodosAction),
    ...promoteSubactionsToActions(ownerRoutinesAction),
    ...promoteSubactionsToActions(scheduledTaskAction),
  ];

  it("loads only CALENDAR for a calendar read", async () => {
    const exposed = ["DISCOVER_ACTIONS", "REPLY", "IGNORE", "STOP"];
    const result = await discoveryHarness(
      ownerCatalog,
      { content: { text: "what's on my calendar tomorrow" } } as Memory,
      { catalogIndex: true, exposed },
    ).call({ query: "what's on my calendar tomorrow" });
    expect(result?.data?.inferredContexts).toEqual(["calendar"]);
    expect(result?.data?.loadedTools).toEqual(["CALENDAR"]);
    expect(result?.data?.matchCount).toBe(1);
    expect(exposed.filter((name) => name.startsWith("OWNER_"))).toEqual([]);
  });
});
