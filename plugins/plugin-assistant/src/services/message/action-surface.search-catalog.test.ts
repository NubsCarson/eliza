/** Retrieval reuses each action's search entry until a field it indexes changes. */
import type { Action } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import * as actionCatalog from "../../runtime/action-catalog";
import { retrieveContextualPlannerActions } from "./action-surface";

function action(name: string, description: string): Action {
  return {
    name,
    description,
    contexts: ["general"],
    similes: [],
    examples: [],
    validate: async () => true,
    handler: async () => ({ success: true }),
  };
}

describe("planner search catalog reuse", () => {
  it("indexes an unchanged action once across retrievals", () => {
    const build = vi.spyOn(actionCatalog, "buildActionCatalog");
    const indexBuilds = () =>
      build.mock.calls.filter(
        ([, options]) => options?.includeSearchMetadata !== false,
      ).length;
    const actions = [
      action("NOTE_SAVE", "Save a durable note."),
      action("EVENT_CREATE", "Create a calendar event."),
    ];
    const names = () =>
      retrieveContextualPlannerActions({
        actions,
        query: "save a note about lunch",
      }).actions.map((entry) => entry.name);
    const first = names();
    expect(first).toContain("NOTE_SAVE");
    expect(indexBuilds()).toBe(actions.length);
    expect(names()).toEqual(first);
    expect(indexBuilds()).toBe(actions.length);
    build.mockRestore();
  });

  it("reindexes an action whose description was reassigned", () => {
    const relay = action("RELAY", "Send a message through a connector.");
    const actions = [relay, action("EVENT_CREATE", "Create a calendar event.")];
    const names = () =>
      retrieveContextualPlannerActions({
        actions,
        query: "zorblax",
      }).actions.map((entry) => entry.name);
    expect(names()).not.toContain("RELAY");
    relay.description = "Send a message. connectors[1]: zorblax";
    expect(names()).toContain("RELAY");
  });
});
