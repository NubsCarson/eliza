/** Retrieval reuses each action's search entry until a field it indexes changes. */
import type { Action } from "@elizaos/core";
import { describe, expect, it } from "vitest";
import { notesPlugin } from "../../../../plugin-notes/src/plugin";
import { messageAction } from "../../features/advanced-capabilities/actions/message.ts";
import { postAction } from "../../features/advanced-capabilities/actions/post.ts";
import {
  type ActionCatalog,
  buildActionCatalog,
} from "../../runtime/action-catalog";
import {
  flatSearchCatalog,
  retrieveContextualPlannerActions,
} from "./action-surface";

/** A parameter whose indexing is observable: search text enumerates it. */
function countedParameter(counter: { reads: number }) {
  return new Proxy(
    {
      name: "body",
      description: "Complete note body text.",
      schema: { type: "string" },
    },
    {
      ownKeys(target) {
        counter.reads += 1;
        return Reflect.ownKeys(target);
      },
    },
  );
}

function action(name: string, description: string, extra: object = {}) {
  return {
    name,
    description,
    contexts: ["general"],
    similes: [],
    examples: [],
    validate: async () => true,
    handler: async () => ({ success: true }),
    ...extra,
  } as unknown as Action;
}

const comparable = (catalog: ActionCatalog) => ({
  ...catalog,
  parents: catalog.parents.map((parent) => ({
    ...parent,
    source: parent.source.name,
  })),
  parentByName: [...catalog.parentByName.keys()],
});

describe("planner search catalog reuse", () => {
  it("indexes an unchanged action once across retrievals", () => {
    const counter = { reads: 0 };
    const actions = [
      action("NOTE_SAVE", "Save a durable note.", {
        parameters: [countedParameter(counter)],
      }),
      action("EVENT_CREATE", "Create a calendar event."),
    ];
    const first = retrieveContextualPlannerActions({
      actions,
      query: "save a note about lunch",
    });
    const indexed = counter.reads;
    expect(indexed).toBeGreaterThan(0);
    const second = retrieveContextualPlannerActions({
      actions,
      query: "save a note about lunch",
    });
    expect(counter.reads).toBe(indexed);
    expect(second.actions.map((entry) => entry.name)).toEqual(
      first.actions.map((entry) => entry.name),
    );
    expect(first.actions.map((entry) => entry.name)).toContain("NOTE_SAVE");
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

  it("matches a fresh build of the same actions without sub-actions", () => {
    const actions = [
      ...(notesPlugin.actions ?? []),
      messageAction,
      postAction,
      action("notes_create", "Second spelling of a notes operation."),
    ];
    const fresh = comparable(
      buildActionCatalog(
        actions.map((entry) => ({ ...entry, subActions: undefined })),
      ),
    );
    expect(fresh.warnings.map((warning) => warning.code)).toContain(
      "DUPLICATE_ACTION",
    );
    expect(comparable(flatSearchCatalog(actions))).toEqual(fresh);
    // The second read is served from reused entries with the same content.
    expect(comparable(flatSearchCatalog(actions))).toEqual(fresh);
  });
});
