import { randomUUID } from "node:crypto";
import type {
  ActionResult,
  IAgentRuntime,
  JsonObject,
  Memory,
  UUID,
} from "@elizaos/core";
import { createTestRuntime } from "@elizaos/testing/runtime";
import { afterAll, beforeAll, expect, it } from "vitest";
import { triggerAction } from "../src/actions/trigger.ts";
import { OWNER_ITEM_LOOKUP_SERVICE } from "../src/triggers/types.ts";

// Live 2026-10-07 (step-1791366166432-2urc1s): an empty TRIGGER read said
// "No triggers exist." while an owner reminder was active; the reply claimed
// the reminder would not go off, and it fired. With the owner-item family
// registered, an empty trigger read must not read as a fact about reminders.
let fixture: Awaited<ReturnType<typeof createTestRuntime>>;
beforeAll(async () => {
  fixture = await createTestRuntime({ characterName: "TriggerScope" });
  const runtime = fixture.runtime as IAgentRuntime;
  const getService = runtime.getService.bind(runtime);
  runtime.getService = ((name: string) =>
    name === OWNER_ITEM_LOOKUP_SERVICE
      ? { findActiveOwnerItems: async () => [] }
      : getService(name)) as typeof runtime.getService;
});
afterAll(async () => {
  await fixture?.cleanup();
});

function run(parameters: JsonObject): Promise<ActionResult> {
  const message = {
    entityId: fixture.runtime.agentId,
    agentId: fixture.runtime.agentId,
    roomId: randomUUID() as UUID,
    content: { text: "what reminders do i have" },
  } as Memory;
  return triggerAction.handler(fixture.runtime, message, undefined, {
    parameters,
  }) as Promise<ActionResult>;
}

it("scopes an empty trigger list to triggers when owner reminders are kept apart", async () => {
  const result = await run({ action: "list" });
  expect(result.success).toBe(true);
  expect(result.text).not.toMatch(/no reminders/i);
  expect(result.text).toContain("owner reminders");
});

it("scopes a trigger miss and carries no user-facing reminder claim", async () => {
  const miss = await run({ action: "delete", displayName: "water the cactus" });
  expect(miss.success).toBe(false);
  expect(miss.error).toBe("TRIGGER_NOT_FOUND");
  expect(miss.text).toContain("owner reminders");

  const untargeted = await run({ action: "toggle" });
  expect(untargeted.error).toBe("TRIGGER_MISSING_TARGET");
  expect(untargeted.text).toContain("owner reminders");
  expect(untargeted.userFacingText).toBeUndefined();
});
