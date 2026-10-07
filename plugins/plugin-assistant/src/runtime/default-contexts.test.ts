/** Stage-1 catalog lines keep timed reminders apart from untimed todos. */
import { expect, it } from "vitest";
import { formatAvailableContextsForPrompt } from "../services/message/context-catalog";
import { DEFAULT_CONTEXT_DEFINITIONS } from "./default-contexts";

// Live 2026-10-07 (step-1791372682775-lmc2nv): right after a reminder was
// set, "never mind, cancel the bank one" chose ['simple','todos'] while the
// catalog read "todos: Task lists and reminders.", and the planner looked
// for the reminder as a todo. The explicit "cancel the call the bank
// reminder" chose tasks and reached OWNER_REMINDERS_CANCEL.
it("routes timed reminders to tasks and untimed checklist items to todos", () => {
  const lines = formatAvailableContextsForPrompt(
    DEFAULT_CONTEXT_DEFINITIONS,
  ).split("\n");
  const description = (id: string) =>
    lines.find((line) => line.startsWith(`- ${id}: `))?.slice(id.length + 4) ??
    "";
  expect(description("tasks")).toContain("Timed reminders and alarms");
  expect(description("todos")).toContain("no set time");
  expect(description("todos")).toContain(
    "reminders and alarms are under tasks",
  );
  for (const id of ["tasks", "todos"]) {
    expect(description(id).length).toBeLessThanOrEqual(80);
  }
});
