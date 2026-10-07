/**
 * CONTACT owns people and relationships, not stored facts. Declaring the
 * memory context made it the memory-domain representative, so a "forget" turn
 * routed to contexts=["memory"] exposed CONTACT_DELETE instead of
 * MEMORY_DELETE (live 2026-10-07, step-1791365850438-buavwx and
 * step-1791342572665-xpdkmf).
 */
import { promoteSubactionsToActions } from "@elizaos/core";
import { expect, it } from "vitest";
import { retrieveContextualPlannerActions } from "../services/message/action-surface";
import { createContactActions } from "./contact";
import { memoryAction } from "./memories";

const { contactAction } = createContactActions({
  resolveGraph: async () => null,
  hasContextSignal: () => false,
});
const actions = [
  ...promoteSubactionsToActions(contactAction),
  ...promoteSubactionsToActions(memoryAction),
];

it("declares no memory context and no duplicate contexts", () => {
  expect(contactAction.contexts).not.toContain("memory");
  expect(new Set(contactAction.contexts).size).toBe(
    contactAction.contexts?.length,
  );
});

it.each([
  [
    "u can drop the tea thing, forget it",
    "delete the stored fact that genmaicha is the user's favorite tea",
  ],
  [
    "ok forget the tea thing",
    "remove the stored fact that the user's favorite tea is gyokuro",
  ],
])("loads MEMORY_DELETE, not CONTACT_DELETE, for %s", (query, intent) => {
  const names = retrieveContextualPlannerActions({
    actions,
    query,
    intents: [intent],
    contexts: ["memory"],
    deferUnscopedBootstrap: true,
  }).actions.map((action) => action.name);
  expect(names[0]).toBe("MEMORY_DELETE");
  expect(names).not.toContain("CONTACT_DELETE");
});
