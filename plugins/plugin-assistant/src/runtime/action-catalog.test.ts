/** The flat search catalog reuses an action's entry only while the action is unchanged. */
import type { Action } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { buildActionCatalog, buildFlatActionCatalog } from "./action-catalog";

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

describe("flat action catalog", () => {
  it("reuses an unchanged action's entry across builds", () => {
    const actions = [
      action("NOTE_CREATE", "Create a note."),
      action("NOTE_DELETE", "Delete a note."),
    ];
    const first = buildFlatActionCatalog(actions).parents;
    const second = buildFlatActionCatalog(actions).parents;
    expect(second.map((parent) => parent.name)).toEqual([
      "NOTE_CREATE",
      "NOTE_DELETE",
    ]);
    second.forEach((parent, index) => {
      expect(parent).toBe(first[index]);
    });
  });

  it("rebuilds the entry of an action whose description was reassigned", () => {
    const relay = action("RELAY", "Send a message through a connector.");
    const before = buildFlatActionCatalog([relay]).parents[0];
    relay.description = "Send a message. connectors[1]: zorblax";
    const after = buildFlatActionCatalog([relay]).parents[0];
    expect(after).not.toBe(before);
    expect(after?.searchText).toContain("zorblax");
  });

  it("lists every action as its own entry, as the grouped build does without sub-actions", () => {
    const parent = {
      ...action("NOTES", "Manage notes."),
      subActions: ["NOTES_READ"],
    };
    const actions = [
      parent,
      action("NOTES_READ", "Read a note."),
      action("notes", "A duplicate spelling."),
    ];
    const flat = buildFlatActionCatalog(actions);
    const grouped = buildActionCatalog(
      actions.map((entry) => ({ ...entry, subActions: undefined })),
    );
    const withoutSource = ({
      source: _source,
      ...entry
    }: {
      source: unknown;
    }) => entry;
    expect(flat.parents.map(withoutSource)).toEqual(
      grouped.parents.map(withoutSource),
    );
    expect(flat.warnings).toEqual(grouped.warnings);
    expect(flat.parents[0]?.source).toBe(parent);
  });
});
