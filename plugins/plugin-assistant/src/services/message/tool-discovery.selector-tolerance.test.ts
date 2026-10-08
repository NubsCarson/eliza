/** Empty selector arrays count as omitted; a malformed selector is refused once and not retried. */
import type {
  Action,
  ActionParameters,
  Memory,
  PlannerTrajectory,
} from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { partitionRedundantSucceededCalls } from "../../runtime/planner-loop.ts";
import { discoveryHarness } from "../__tests__/discovery-harness.ts";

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
    const tolerant = discoveryHarness(catalog, message);
    const reference = discoveryHarness(catalog, message);
    const result = await tolerant.call(sent);
    expect(result?.success).toBe(true);
    expect(result).toEqual(await reference.call(same));
    expect(tolerant.loads).toEqual(reference.loads);
  });

  it("loads the task's tools for a {contexts: []} call", async () => {
    const { call, loads } = discoveryHarness(catalog, message);
    const result = await call({ contexts: [] });
    expect(result?.data?.loadedTools).toContain("NOTES_CREATE");
    expect(loads).toHaveLength(1);
  });

  it("still loads exact names sent beside a query and contexts", async () => {
    const { call } = discoveryHarness(catalog, message);
    const result = await call({
      names: ["NOTES_LIST"],
      query: "create",
      contexts: ["calendar"],
    });
    expect(result?.success).toBe(true);
    expect(result?.data?.loadedTools).toEqual(["NOTES_LIST"]);
  });
});

describe("malformed selectors", () => {
  async function expectRefusedOnce(turn: Memory, params: ActionParameters) {
    const { call, loads } = discoveryHarness(catalog, turn);
    const result = await call(params);
    expect(result?.success).toBe(false);
    expect(result?.data).toMatchObject({
      coachingFailure: true,
      retryable: false,
    });
    expect(result?.error).toContain("No tools were loaded");
    expect(loads).toEqual([]);
    // The planner loop skips an identical repeat of a non-retryable call.
    const repeat = { id: "repeat", name: "DISCOVER_ACTIONS", params };
    const trajectory: PlannerTrajectory = {
      context: { id: "turn", events: [] },
      steps: [{ iteration: 1, toolCall: { ...repeat, id: "first" }, result }],
      archivedSteps: [],
      plannedQueue: [],
      evaluatorOutputs: [],
    };
    expect(
      partitionRedundantSucceededCalls([repeat], trajectory).nonRetryable,
    ).toEqual([repeat]);
  }

  it.each([
    ["a blank name beside a query", { names: [""], query: "create a note" }],
    ["a non-string name beside a query", { names: [7], query: "notes" }],
    ["a blank query", { query: "   " }],
    ["a non-string context", { contexts: [7] }],
    ["contexts that is not an array", { contexts: "notes" }],
    ["an unknown mode beside a query", { mode: "list", query: "notes" }],
  ])("refuses %s and does not retry it", (_label, params) =>
    expectRefusedOnce(message, params),
  );

  it("refuses an empty load without task context and does not retry it", () =>
    expectRefusedOnce({ content: { text: "" } } as Memory, {}));
});
