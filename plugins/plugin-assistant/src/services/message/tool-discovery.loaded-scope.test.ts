/** Discovery scope for routing tiers and redundant loads of exposed tools. */

import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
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
import { retrieveContextualPlannerActions } from "./action-surface.ts";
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

// Live 2026-10-07 (step-1791393701819-vx66yx, Eliza Research, Stage-1
// contexts ['general']): after a web-app build request, the owner's follow-up
// "yeah do it" carried the resolved intent below. The planner held web reads
// only and called DISCOVER_ACTIONS {}. "web" in the intent inferred the web
// domain, the search ranked only web-context tools and returned the same
// three, and the reply told the owner no deploy action existed while TASKS
// was authorized. Metadata below mirrors the registered actions' contexts.
describe("current-task search for a web page build", () => {
  const followUp = { content: { text: "yeah do it" } } as Memory;
  const buildIntent =
    "Build a web app page explaining the thoughts/analysis on the eliza-plugin-homonym plugin (3 word guesses, x402 $0.01 base usdc micro-payments, triple-homonym detection, evm agent spend-cap edge case, 0 stars single-author) and deploy it as a live page, then return the shipped URL";
  const liveCatalog: Action[] = [
    {
      name: "TASKS",
      description:
        "Delegate coding work to coding sub-agents. Also the path for a web app/page/site/interactive HTML the user wants built and hosted with a live link: use either create or spawn_agent — the same spawn contract publishes it to the configured host and reports the live URL.",
      routingHint:
        'building a web app/page/site/interactive HTML the user wants hosted at a live link ("make me a website", "host it and give me the link") -> TASKS action=create or spawn_agent (either one)',
      contexts: ["code", "automation", "agent_internal", "connectors"],
      tags: ["domain:coding", "resource:coding-task", "capability:delegate"],
    },
    {
      name: "SHELL",
      description:
        "Run shell commands with complete foreground output and manage background shell sessions.",
      contexts: ["code", "terminal", "automation"],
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
  const everyTool = [
    ...livePlannerTools,
    ...liveCatalog
      .map((action) => action.name)
      .filter((name) => !livePlannerTools.includes(name)),
  ];

  function liveDiscovery(
    exposed: string[],
    catalogIndex = true,
    turn: Memory = followUp,
    taskIntents: string[] = [buildIntent],
  ) {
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
        taskIntents,
        exposedToolNames: () => [...exposed],
      },
    );
    return (parameters: Record<string, unknown>) =>
      discovery.handler?.(runtime, turn, undefined, { parameters });
  }

  it("keeps the build owner and coding tools eligible beside the web reads", async () => {
    const exposed = [...livePlannerTools];
    const result = await liveDiscovery(exposed)({});
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Selected matching tools enabled");
    expect(result?.data?.loadedTools).toEqual(
      expect.arrayContaining(["TASKS", "SHELL"]),
    );
    expect(exposed).toEqual(expect.arrayContaining(["TASKS", "SHELL"]));
  });

  it("does not scope a direct build request to the web by its wording", async () => {
    const exposed = [...livePlannerTools];
    const result = await liveDiscovery(
      exposed,
      true,
      {
        content: {
          text: "can u build a web app page explaining ur thoughts on that plugin and deploy it",
        },
      } as Memory,
      [
        "Build a web app page explaining thoughts on the eliza-plugin-homonym plugin and deploy it as a live page",
      ],
    )({});
    expect(result?.data).not.toHaveProperty("inferredContexts");
    expect(result?.data?.loadedTools).toContain("TASKS");
  });

  it("reports the no-op and returns the index when every match is loaded", async () => {
    const exposed = [...everyTool];
    const call = liveDiscovery(exposed);
    const result = await call({});
    expect(result?.success).toBe(true);
    expect(result?.text).toContain("Nothing new loaded");
    expect(result?.text).not.toContain("Selected matching tools enabled");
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
    const result = await liveDiscovery([...everyTool], false)({});
    expect(result?.text).toContain("mode=describe,names=[]");
    expect(result?.data).not.toHaveProperty("catalog");
    expect(result?.data?.loadedTools).toEqual([]);
  });

  it("still enables a task match the planner did not hold", async () => {
    const exposed = everyTool.filter((name) => name !== "WEB_FETCH");
    const result = await liveDiscovery(exposed)({});
    expect(result?.text).toContain("Selected matching tools enabled");
    expect(result?.data?.loadedTools).toContain("WEB_FETCH");
    expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
  });

  // Live 2026-10-08 (step-1791429033817-826yz3): the planner's own first
  // query for the same build. "web" in it scoped the search to the web
  // domain, the load returned the three web reads the planner already held
  // (matchCount 3), and eleven planner calls later nothing had been built.
  const liveQuery =
    "build deploy publish static web app page to nubilio.org apps path";

  it("searches past a query-named domain whose scope holds only loaded tools", async () => {
    const exposed = [...livePlannerTools];
    const result = await liveDiscovery(exposed)({ query: liveQuery });
    expect(result?.text).toContain("Selected matching tools enabled");
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual(
      expect.arrayContaining(["TASKS", "SHELL", "WEB_FETCH"]),
    );
    expect(exposed).toContain("TASKS");
  });

  // The scope answers the query while it still adds a tool: the same query
  // from a planner without WEB_FETCH loads the web reads and nothing else.
  it.each([[liveQuery], ["fetch a web page"]])(
    "keeps the planner query %j scoped to the domain it names while the scope adds a tool",
    async (query) => {
      const exposed = livePlannerTools.filter((name) => name !== "WEB_FETCH");
      const result = await liveDiscovery(exposed)({ query });
      expect(result?.text).toContain("Selected matching tools enabled");
      expect(result?.data?.inferredContexts).toEqual(["web"]);
      const loaded = result?.data?.loadedTools as string[];
      expect(loaded).toContain("WEB_FETCH");
      for (const name of loaded)
        expect(
          liveCatalog.find((action) => action.name === name)?.contexts,
        ).toContain("web");
      expect(exposed).not.toContain("TASKS");
      expect(result?.data).not.toHaveProperty("alreadyLoadedTools");
    },
  );

  it("keeps the scope for a host that does not report its tool list", async () => {
    const discovery = createPlannerToolDiscoveryAction(
      liveCatalog,
      () => {},
      async () => liveCatalog,
    );
    const result = await discovery.handler?.(runtime, followUp, undefined, {
      parameters: { query: liveQuery },
    });
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual([
      "ATTACHMENT",
      "WEB_FETCH",
      "WEB_SEARCH",
    ]);
  });

  it("describes past the scope the same way without loading", async () => {
    const exposed = [...livePlannerTools];
    const result = await liveDiscovery(exposed)({
      mode: "describe",
      query: liveQuery,
    });
    const described = ((result?.data?.catalog ?? []) as { name: string }[]).map(
      (entry) => entry.name,
    );
    expect(described).toEqual(expect.arrayContaining(["TASKS", "WEB_FETCH"]));
    expect(exposed).toEqual(livePlannerTools);
  });

  it("narrows a planner query to the domain operation it requests", async () => {
    const result = await liveDiscovery([...livePlannerTools])({
      query: "search the web for the homonym plugin",
    });
    expect(result?.data?.inferredContexts).toEqual(["web"]);
    expect(result?.data?.loadedTools).toEqual(["WEB_SEARCH"]);
  });

  it("keeps an explicit contexts argument as a hard scope over loaded tools", async () => {
    const exposed = [...livePlannerTools];
    const result = await liveDiscovery(exposed)({
      query: liveQuery,
      contexts: ["web"],
    });
    expect(result?.data).not.toHaveProperty("inferredContexts");
    expect(result?.data?.loadedTools).toEqual([
      "ATTACHMENT",
      "WEB_FETCH",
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
        actions: [...liveCatalog, pageCreate],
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
    expect(names("search the web for the homonym plugin", ["web"])).toEqual([
      "WEB_SEARCH",
    ]);
  });

  it("leaves the initial routing bootstrap narrowed to the inferred domain", () => {
    for (const bootstrap of [
      { deferUnscopedBootstrap: true },
      {
        selectedActions: liveCatalog.filter(
          (action) => action.name === "TERMINAL_SHELL",
        ),
      },
    ]) {
      const names = retrieveContextualPlannerActions({
        actions: liveCatalog,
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

// Review of 248c22c05fc: with the owner families in the catalog, a domain
// word that only added members made "what's on my calendar tomorrow" load
// CALENDAR plus five more life-management umbrellas (10 tools, 25 matches)
// where the scope had loaded CALENDAR alone.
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
  const turn = {
    content: { text: "what's on my calendar tomorrow" },
  } as Memory;
  function ownerDiscovery(exposed: string[]) {
    const discovery = createPlannerToolDiscoveryAction(
      ownerCatalog,
      (actions) => {
        for (const action of actions)
          if (!exposed.includes(action.name)) exposed.push(action.name);
      },
      async () => ownerCatalog,
      { catalogIndex: true, exposedToolNames: () => [...exposed] },
    );
    return (parameters: Record<string, unknown>) =>
      discovery.handler?.(runtime, turn, undefined, { parameters });
  }

  it("loads only CALENDAR for a calendar read", async () => {
    const exposed = ["DISCOVER_ACTIONS", "REPLY", "IGNORE", "STOP"];
    const result = await ownerDiscovery(exposed)({
      query: "what's on my calendar tomorrow",
    });
    expect(result?.data?.inferredContexts).toEqual(["calendar"]);
    expect(result?.data?.loadedTools).toEqual(["CALENDAR"]);
    expect(result?.data?.matchCount).toBe(1);
    expect(exposed.filter((name) => name.startsWith("OWNER_"))).toEqual([]);
  });
});
