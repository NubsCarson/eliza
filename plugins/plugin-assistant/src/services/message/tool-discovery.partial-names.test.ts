/**
 * An exact-name load admits the names that pass admission and reports the
 * rest. Live 2026-10-08 (step-1791429033817-826yz3): with TASKS_SPAWN_AGENT
 * loaded, the planner asked six times for TASKS_CREATE and its siblings
 * together with invented names (WEBSITE_PUBLISH, STATIC_DEPLOY) and protocol
 * names (REPLY, STOP, RESTORE_CONTEXT, DISCOVER_ACTIONS). Each call was refused
 * whole with "Requested tool family was not admitted by the current capability
 * and permission checks", which was false for TASKS, and the page it had been
 * asked to build was never built.
 *
 * The admission below is the pipeline's own (collectFreshDiscoveryActions with
 * the real role, policy, private, connector and validate gates).
 */
import {
  _resetActionRolePolicyCacheForTests,
  type Action,
  ActionMode,
  AgentRuntime,
  type Memory,
  promoteSubactionsToActions,
  type RoleGateRole,
} from "@elizaos/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectFreshDiscoveryActions } from "./action-surface";
import {
  collectDiscoveryCatalogActions,
  createPlannerToolDiscoveryAction,
} from "./tool-discovery.ts";

const previousPolicy = process.env.ACTION_ROLE_POLICY;
beforeEach(() => {
  // The live bot's operator policy: only the owner may delegate.
  process.env.ACTION_ROLE_POLICY = JSON.stringify({ TASKS: "OWNER" });
  _resetActionRolePolicyCacheForTests();
});
afterEach(() => {
  if (previousPolicy === undefined) delete process.env.ACTION_ROLE_POLICY;
  else process.env.ACTION_ROLE_POLICY = previousPolicy;
  _resetActionRolePolicyCacheForTests();
});

// The orchestrator's umbrella shape: a USER role gate and promoted operations.
const tasksParent: Action = {
  name: "TASKS",
  description: "Delegate work to coding sub-agents.",
  similes: [],
  examples: [],
  contexts: ["code"],
  roleGate: { minRole: "USER" },
  parameters: [
    {
      name: "action",
      description: "Operation.",
      required: true,
      schema: {
        type: "string",
        enum: ["create", "spawn_agent", "list_agents"],
      },
    },
  ],
  validate: async () => true,
  handler: async () => ({ success: true }),
};

function fixture(
  role: RoleGateRole,
  startingTools: string[] = [],
  /** The turn's scoped actions, as pipeline.ts derives them from the registry. */
  turnScope: (registered: readonly Action[]) => readonly Action[] = (
    registered,
  ) => registered,
) {
  const runtime = new AgentRuntime({
    character: { name: "Partial names", bio: "Test" },
    logLevel: "fatal",
  });
  const registered: Action[] = [
    ...promoteSubactionsToActions(tasksParent),
    {
      name: "SHELL",
      description: "Run shell commands",
      contexts: ["code"],
      roleGate: { minRole: "OWNER" },
    },
    {
      name: "WEB_FETCH",
      description: "Fetch a web page",
      contexts: ["web"],
    },
    {
      name: "REPLY",
      description: "Reply to the user",
      contexts: ["general"],
    },
    {
      name: "HIDDEN_RECORD",
      description: "Private record",
      contexts: ["general"],
      private: true,
    },
    {
      name: "CONNECTOR_SEND",
      description: "Send through a connector account",
      contexts: ["general"],
      connectorAccountPolicy: { provider: "unregistered-provider" },
    } as Action,
    {
      name: "DISABLED_TOOL",
      description: "Unavailable right now",
      contexts: ["general"],
      validate: async () => false,
    },
    {
      name: "LEDGER",
      description: "Ledger family",
      contexts: ["finance"],
      subActions: ["LEDGER_READ", "LEDGER_CLOSE"],
    },
    {
      name: "LEDGER_READ",
      description: "Read ledger entries",
      contexts: ["finance"],
    },
    {
      name: "LEDGER_CLOSE",
      description: "Close the ledger",
      contexts: ["finance"],
      roleGate: { minRole: "OWNER" },
    },
  ];
  runtime.actions.push(...registered);
  const message = {
    entityId: "00000000-0000-0000-0000-000000000001",
    content: { text: "make one explaining the repo", channelType: "DM" },
  } as Memory;
  // pipeline.ts passes one per-turn action list to the catalog and to every
  // fresh admission; an exact-name load must admit from that list.
  const scopedTurnActions = turnScope(runtime.actions);
  const admission = {
    runtime,
    actions: scopedTurnActions,
    message,
    state: { text: "", values: {}, data: {} },
    selectedContexts: ["general" as const],
    userRoles: [role],
  };
  const exposed = ["REPLY", "IGNORE", "STOP", "DISCOVER_ACTIONS"].concat(
    startingTools,
  );
  const loads: string[][] = [];
  const discovery = createPlannerToolDiscoveryAction(
    collectDiscoveryCatalogActions({
      actions: scopedTurnActions,
      message,
      selectedContexts: admission.selectedContexts,
      userRoles: admission.userRoles,
    }),
    (actions) => {
      loads.push(actions.map((action) => action.name));
      for (const action of actions)
        if (!exposed.includes(action.name)) exposed.push(action.name);
    },
    (names) => collectFreshDiscoveryActions({ ...admission, names }),
    { exposedToolNames: () => [...exposed] },
  );
  const call = (names: string[]) =>
    discovery.handler?.(runtime, message, undefined, {
      parameters: { names },
    });
  return { call, loads, exposed };
}

const loadedNames = (loads: string[][]) => loads.flat();
// The result with the caller's own name masked: what a refusal can reveal.
const masked = (result: unknown, name: string) =>
  JSON.stringify(result).replaceAll(name, "<NAME>");

describe("exact-name load with names that are not all admitted", () => {
  it("loads the admitted names from the live call and reports the rest", async () => {
    const { call, loads, exposed } = fixture("OWNER", ["TASKS_SPAWN_AGENT"]);
    const result = await call([
      "TASKS_CREATE",
      "TASKS_LIST_AGENTS",
      "WEBSITE_PUBLISH",
      "STATIC_DEPLOY",
      "TASKS_SPAWN_AGENT",
      "SHELL",
      "DISCOVER_ACTIONS",
      "RESTORE_CONTEXT",
      "REPLY",
      "IGNORE",
      "STOP",
    ]);
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(
      expect.arrayContaining([
        "TASKS_CREATE",
        "TASKS_LIST_AGENTS",
        "TASKS_SPAWN_AGENT",
        "SHELL",
      ]),
    );
    expect(result?.data?.notAdmitted).toEqual([
      "WEBSITE_PUBLISH",
      "STATIC_DEPLOY",
    ]);
    // IGNORE is not registered here; like STOP it is a loop-owned terminal.
    expect(result?.data?.protocolTools).toEqual([
      "DISCOVER_ACTIONS",
      "RESTORE_CONTEXT",
      "IGNORE",
      "STOP",
    ]);
    expect(result?.text).toContain(
      "Loaded with complete schemas and ready to call: TASKS_CREATE, TASKS_LIST_AGENTS, TASKS_SPAWN_AGENT, SHELL, REPLY.",
    );
    expect(result?.text).toContain(
      "Names not admitted: WEBSITE_PUBLISH, STATIC_DEPLOY (",
    );
    expect(result?.text).toContain("the loaded tools are unaffected");
    expect(result?.text).toContain(
      "Do not substitute an unrelated family for an operation that did not load.",
    );
    expect(result?.text).not.toMatch(/family was not admitted|permission/);
    expect(exposed).toEqual(
      expect.arrayContaining(["TASKS_CREATE", "TASKS_LIST_AGENTS", "SHELL"]),
    );
    expect(loads).toHaveLength(1);
  });

  it("keeps the unchanged result when every name is admitted", async () => {
    const { call } = fixture("OWNER");
    const result = await call(["TASKS_CREATE", "SHELL"]);
    expect(result).toMatchObject({
      success: true,
      text: "Named tools enabled for execution with complete schemas in the current tool surface. No domain work or data mutation ran. Use those tools to continue the requested work.",
      data: { loadedTools: ["TASKS_CREATE", "SHELL"] },
    });
    expect(result?.data).not.toHaveProperty("notAdmitted");
    expect(result?.data).not.toHaveProperty("protocolTools");
  });

  it("fails and names the refused names when none is admitted", async () => {
    const { call, loads } = fixture("OWNER");
    const result = await call(["WEBSITE_PUBLISH", "STATIC_DEPLOY", "STOP"]);
    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({
      coachingFailure: true,
      notAdmitted: ["WEBSITE_PUBLISH", "STATIC_DEPLOY"],
      protocolTools: ["STOP"],
    });
    expect(result?.error).toContain(
      "Names not admitted: WEBSITE_PUBLISH, STATIC_DEPLOY (",
    );
    expect(result?.error).toContain("No tools were loaded.");
    expect(result?.error).toContain(
      "Do not substitute an unrelated family for the requested operation.",
    );
    expect(loads).toEqual([]);
  });

  it("does not count protocol tools the planner always has as a refusal", async () => {
    const { call, loads } = fixture("OWNER");
    const protocolOnly = await call([
      "STOP",
      "DISCOVER_ACTIONS",
      "RESTORE_CONTEXT",
    ]);
    expect(protocolOnly?.success).toBe(true);
    expect(protocolOnly?.data).toMatchObject({
      protocolTools: ["STOP", "DISCOVER_ACTIONS", "RESTORE_CONTEXT"],
      loadedTools: [],
    });
    expect(protocolOnly?.data).not.toHaveProperty("notAdmitted");
    expect(protocolOnly?.text).toContain("planner protocol tools");
    expect(loads).toEqual([]);
    const beside = await call(["TASKS_CREATE", "STOP"]);
    expect(beside?.success).toBe(true);
    expect(beside?.data?.loadedTools).toEqual(["TASKS_CREATE"]);
    expect(beside?.data).not.toHaveProperty("notAdmitted");
    // REPLY is a registered action as well: it is admitted, not refused.
    const registeredTerminal = await call(["REPLY"]);
    expect(registeredTerminal?.success).toBe(true);
    expect(registeredTerminal?.text).toContain("Already loaded: REPLY is");
  });

  it("reports names the planner already holds as already loaded beside a refused one", async () => {
    const { call } = fixture("OWNER", ["TASKS_SPAWN_AGENT"]);
    const result = await call(["TASKS_SPAWN_AGENT", "APP_DEPLOY"]);
    expect(result?.success).toBe(true);
    expect(result?.data).toMatchObject({
      alreadyLoadedTools: ["TASKS_SPAWN_AGENT"],
      notAdmitted: ["APP_DEPLOY"],
      loadedTools: [],
    });
    expect(result?.text).toContain("Already loaded: TASKS_SPAWN_AGENT is");
    expect(result?.text).toContain("Names not admitted: APP_DEPLOY (");
  });
});

describe("exact-name load never widens admission", () => {
  it.each(["ADMIN", "USER", "GUEST"] as const)(
    "loads no TASKS tool for a %s caller the owner-only policy excludes",
    async (role) => {
      const { call, loads, exposed } = fixture(role);
      const result = await call([
        "TASKS",
        "TASKS_CREATE",
        "TASKS_SPAWN_AGENT",
        "TASKS_LIST_AGENTS",
        "WEBSITE_PUBLISH",
        "WEB_FETCH",
        "STOP",
      ]);
      expect(result?.success).toBe(true);
      expect(result?.data?.loadedTools).toEqual(["WEB_FETCH"]);
      expect(loadedNames(loads)).toEqual(["WEB_FETCH"]);
      expect(exposed.some((name) => name.startsWith("TASKS"))).toBe(false);
      // Forbidden and unknown names sit in one list, in the caller's order.
      expect(result?.data?.notAdmitted).toEqual([
        "TASKS",
        "TASKS_CREATE",
        "TASKS_SPAWN_AGENT",
        "TASKS_LIST_AGENTS",
        "WEBSITE_PUBLISH",
      ]);
      const onlyRefused = await call(["TASKS_CREATE", "TASKS_SPAWN_AGENT"]);
      expect(onlyRefused?.success).toBe(false);
      expect(exposed.some((name) => name.startsWith("TASKS"))).toBe(false);
    },
  );

  it.each([
    ["a role-forbidden tool", "SHELL"],
    ["a promoted child of a policy-forbidden umbrella", "TASKS_CREATE"],
    ["a private tool", "HIDDEN_RECORD"],
    ["a connector-policy denial", "CONNECTOR_SEND"],
    ["a tool whose validate() is false", "DISABLED_TOOL"],
  ])(
    "refuses %s exactly like a name that does not exist",
    async (_label, name) => {
      const unknown = "NOT_A_REGISTERED_TOOL";
      for (const beside of [[], ["WEB_FETCH"]]) {
        const real = fixture("ADMIN");
        const invented = fixture("ADMIN");
        const refused = await real.call([name, ...beside]);
        const missing = await invented.call([unknown, ...beside]);
        expect(masked(refused, name)).toBe(masked(missing, unknown));
        expect(loadedNames(real.loads)).toEqual(beside);
        expect(real.exposed).not.toContain(name);
      }
    },
  );

  it("admits only from the turn's scoped actions and refuses the rest like an unknown name", async () => {
    // SHELL is registered and this caller is its owner, but the turn's scope
    // leaves it out, as a device turn's capability scope does.
    const withoutShell = (registered: readonly Action[]) =>
      registered.filter((action) => action.name !== "SHELL");
    const unknown = "NOT_A_REGISTERED_TOOL";
    const scoped = fixture("OWNER", [], withoutShell);
    const invented = fixture("OWNER", [], withoutShell);
    const refused = await scoped.call(["TASKS_CREATE", "SHELL"]);
    const missing = await invented.call(["TASKS_CREATE", unknown]);
    expect(refused?.success).toBe(true);
    expect(refused?.data?.loadedTools).toEqual(["TASKS_CREATE"]);
    expect(refused?.data?.notAdmitted).toEqual(["SHELL"]);
    expect(masked(refused, "SHELL")).toBe(masked(missing, unknown));
    expect(loadedNames(scoped.loads)).toEqual(["TASKS_CREATE"]);
    expect(scoped.exposed).not.toContain("SHELL");
    const alone = await fixture("OWNER", [], withoutShell).call(["SHELL"]);
    expect(alone?.success).toBe(false);
    expect(alone?.data).toMatchObject({ notAdmitted: ["SHELL"] });
  });

  it("refuses a lifecycle hook exactly like a name that does not exist", async () => {
    // A non-PLANNER action runs from its lifecycle hook and is never a model
    // tool, so naming one must not load it or reveal that it is registered.
    const hook: Action = {
      name: "DELIVERY_RECORD",
      description: "Record delivered items after the reply",
      similes: [],
      examples: [],
      contexts: ["general"],
      mode: ActionMode.ALWAYS_AFTER,
      validate: async () => true,
      handler: async () => ({ success: true }),
    };
    const withHook = (registered: readonly Action[]) => [...registered, hook];
    const unknown = "NOT_A_REGISTERED_TOOL";
    for (const beside of [[], ["WEB_FETCH"]]) {
      const real = fixture("OWNER", [], withHook);
      const invented = fixture("OWNER", [], withHook);
      const refused = await real.call([hook.name, ...beside]);
      const missing = await invented.call([unknown, ...beside]);
      expect(masked(refused, hook.name)).toBe(masked(missing, unknown));
      expect(loadedNames(real.loads)).toEqual(beside);
      expect(real.exposed).not.toContain(hook.name);
    }
  });

  it("does not load a family child the caller is not admitted for", async () => {
    const { call, loads, exposed } = fixture("ADMIN");
    const result = await call(["LEDGER", "LEDGER_CLOSE"]);
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(["LEDGER", "LEDGER_READ"]);
    expect(result?.data?.notAdmitted).toEqual(["LEDGER_CLOSE"]);
    expect(loadedNames(loads)).toEqual(["LEDGER", "LEDGER_READ"]);
    expect(exposed).not.toContain("LEDGER_CLOSE");
    const owner = fixture("OWNER");
    const whole = await owner.call(["LEDGER", "LEDGER_CLOSE"]);
    expect([...((whole?.data?.loadedTools ?? []) as string[])].sort()).toEqual([
      "LEDGER",
      "LEDGER_CLOSE",
      "LEDGER_READ",
    ]);
    expect(whole?.data).not.toHaveProperty("notAdmitted");
  });

  it("keeps a revoked tool refused while the planner still holds it", async () => {
    // The planner was offered SHELL while the caller was an owner; the caller
    // is an admin now.
    const { call, loads, exposed } = fixture("ADMIN", ["SHELL"]);
    const alone = await call(["SHELL"]);
    expect(alone?.success).toBe(false);
    expect(alone?.data).toMatchObject({
      coachingFailure: true,
      notAdmitted: ["SHELL"],
    });
    const beside = await call(["SHELL", "WEB_FETCH"]);
    expect(beside?.success).toBe(true);
    expect(beside?.data?.loadedTools).toEqual(["WEB_FETCH"]);
    expect(beside?.data?.notAdmitted).toEqual(["SHELL"]);
    expect(beside?.data).not.toHaveProperty("alreadyLoadedTools");
    expect(loadedNames(loads)).toEqual(["WEB_FETCH"]);
    expect(exposed.filter((name) => name === "SHELL")).toHaveLength(1);
  });
});
