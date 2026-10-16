/**
 * Planner retrieval cost over a registered action set, with the same action
 * objects on every call (as the runtime keeps them) against fresh copies for
 * every call (reusable only within the call's queries). Runs unchanged on
 * any revision, so the same command measures a base and a change:
 *
 *   bunx vitest bench --run scripts/action-search-catalog.bench.ts
 *
 * Timings and each query's retrieved names are written to
 * test-results/action-search-catalog/; diff the rankings across revisions. The
 * default set is this plugin's own actions; the large set adds renamed copies
 * of them, so the bench reads no package that depends on this one. Each set
 * fails when the two modes retrieve differently for any query.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import type { Action } from "@elizaos/core";
import { describe, expect, test } from "vitest";
import { createAssistantPlugin } from "../src/index.ts";
import { retrieveContextualPlannerActions } from "../src/services/message/action-surface.ts";

const QUERIES = [
  "remind me to call the dentist tomorrow at 9:45am",
  "what's on my calendar today",
  "send sam a message saying i'm running late",
  "build me a tiny tip calculator web app and send me the link",
  "add milk and eggs to my shopping list",
  "search the web for the weather in paris this weekend",
  "save a note: the wifi password is on the fridge",
  "cancel my 3pm meeting",
];

const defaultActions = createAssistantPlugin().actions ?? [];
const largeActions = [
  ...defaultActions,
  ...[1, 2, 3, 4, 5].flatMap((copy) =>
    defaultActions.map((action) => ({
      ...action,
      name: `${action.name}_COPY_${copy}`,
    })),
  ),
];

const rank = (actions: readonly Action[]) =>
  QUERIES.map((query) =>
    retrieveContextualPlannerActions({ actions, query, intents: [query] })
      .actions.map((action) => action.name)
      .join(","),
  );
const copies = (actions: readonly Action[]) =>
  actions.map((action) => ({ ...action }));

describe("planner retrieval over a registered action set", () => {
  for (const [label, actions] of [
    ["default", defaultActions],
    ["large", largeActions],
  ] as const) {
    test(`${label}: ${actions.length} actions, ${QUERIES.length} queries`, {
      timeout: 600_000,
    }, async ({ bench }) => {
      // Reusing work must not change what any query retrieves.
      const rankings = rank(actions);
      expect(rank(copies(actions))).toEqual(rankings);
      mkdirSync("test-results/action-search-catalog", { recursive: true });
      writeFileSync(
        `test-results/action-search-catalog/${label}-rankings.json`,
        `${JSON.stringify(Object.fromEntries(QUERIES.map((query, index) => [query, rankings[index]])), null, 2)}\n`,
      );
      await bench.compare(
        bench(
          "same action objects every call",
          {
            writeResult: `test-results/action-search-catalog/${label}-same.json`,
          },
          () => rank(actions),
        ),
        bench(
          "fresh action objects every call",
          {
            writeResult: `test-results/action-search-catalog/${label}-fresh.json`,
          },
          () => rank(copies(actions)),
        ),
        { iterations: 10, warmupIterations: 2, time: 1_000 },
      );
    });
  }
});
