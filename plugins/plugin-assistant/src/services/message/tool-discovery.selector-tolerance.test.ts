/**
 * Empty selector arrays mean "not given". Live 2026-10-08
 * (step-1791429033817-826yz3): while looking for the tool that builds a web
 * page the planner sent {contexts: []} and, twice, {names: [], query}. Each
 * was refused with "Use query and/or contexts, or exact names, not both",
 * although it had sent one selector, and it never loaded the build tool.
 */
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { createPlannerToolDiscoveryAction } from "./tool-discovery.ts";

const runtime = {} as IAgentRuntime;
const message = {
  content: { text: "save a note that the gyokuro is in the blue tin" },
} as Memory;

const catalog: Action[] = [
  {
    name: "NOTES_CREATE",
    description: "Create and save a note",
    contexts: ["notes"],
  },
  {
    name: "NOTES_LIST",
    description: "List saved notes",
    contexts: ["notes"],
  },
  {
    name: "CALENDAR_CREATE_EVENT",
    description: "Create a calendar event",
    contexts: ["calendar"],
  },
] as Action[];

function discovery() {
  const loads: string[][] = [];
  const action = createPlannerToolDiscoveryAction(
    catalog,
    (actions) => loads.push(actions.map((entry) => entry.name)),
    async () => catalog,
  );
  const call = (parameters: Record<string, unknown>) =>
    action.handler?.(runtime, message, undefined, { parameters });
  return { call, loads };
}

describe("empty selector arrays count as omitted", () => {
  it.each([
    ["contexts: [] alone", { contexts: [] }, {}],
    ["contexts: [] beside names: []", { names: [], contexts: [] }, {}],
    [
      "names: [] beside a query",
      { names: [], query: "create a note" },
      { query: "create a note" },
    ],
    [
      "contexts: [] beside a query",
      { contexts: [], query: "create a note" },
      { query: "create a note" },
    ],
    [
      "names: [] beside contexts",
      { names: [], contexts: ["calendar"] },
      { contexts: ["calendar"] },
    ],
    [
      "names: [] and contexts: [] beside a query",
      { names: [], contexts: [], query: "list notes" },
      { query: "list notes" },
    ],
    [
      "a describe search with names: []",
      { mode: "describe", names: [], query: "create a note" },
      { mode: "describe", query: "create a note" },
    ],
    [
      "a catalog read with contexts: []",
      { mode: "describe", names: [], contexts: [] },
      { mode: "describe", names: [] },
    ],
  ])("treats %s as the same call without them", async (_label, sent, same) => {
    const tolerant = discovery();
    const reference = discovery();
    const result = await tolerant.call(sent);
    expect(result?.success).toBe(true);
    expect(result).toEqual(await reference.call(same));
    expect(tolerant.loads).toEqual(reference.loads);
  });

  it("loads the task's tools for the live {contexts: []} call", async () => {
    const { call, loads } = discovery();
    const result = await call({ contexts: [] });
    expect(result?.data?.loadedTools).toContain("NOTES_CREATE");
    expect(loads).toHaveLength(1);
  });

  it("still loads exact names sent beside a query", async () => {
    const { call } = discovery();
    const result = await call({ names: ["NOTES_LIST"], query: "create" });
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(["NOTES_LIST"]);
  });
});

describe("malformed selectors", () => {
  it.each([
    ["a blank name beside a query", { names: [""], query: "create a note" }],
    ["a non-string name beside a query", { names: [7], query: "notes" }],
    ["a blank query", { query: "   " }],
    ["a non-string context", { contexts: [7] }],
    ["contexts that is not an array", { contexts: "notes" }],
    ["an unknown mode beside a query", { mode: "list", query: "notes" }],
  ])("refuses %s and says what to send instead", async (_label, sent) => {
    const { call, loads } = discovery();
    const result = await call(sent);
    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({
      coachingFailure: true,
      retryable: false,
    });
    expect(result?.error).toContain("Retry with either query");
    expect(result?.error).toContain("or names (an array of exact tool names)");
    expect(result?.error).toContain("No tools were loaded");
    expect(result?.error).not.toContain("not both");
    expect(loads).toEqual([]);
  });
});
